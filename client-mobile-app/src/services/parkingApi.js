import {
  API_BASE_URL,
  CURRENCY_LABEL,
  PAYMENT_DEMO_HEADERS,
  PAYMENT_DEMO_PAYLOAD,
  REQUEST_TIMEOUT_MS,
} from '../config';

export class ApiError extends Error {
  constructor(message, code = 'API_ERROR', status = 0) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Normalize base URL by removing trailing slashes.
 */
function getBaseUrl() {
  return String(API_BASE_URL || '').replace(/\/+$/, '');
}

/**
 * Perform a fetch request with timeout and FastAPI envelope parsing.
 */
async function requestJson(path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${getBaseUrl()}${path}`, {
      ...options,
      signal: controller.signal,
    });

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      throw new ApiError(
        'The server returned an unreadable response.',
        'INVALID_JSON',
        response.status
      );
    }

    if (!response.ok || payload?.ok !== true) {
      const serverMessage =
        payload?.error?.message || `Server error (HTTP ${response.status}).`;
      const serverCode = payload?.error?.code || 'SERVER_ERROR';
      throw new ApiError(serverMessage, serverCode, response.status);
    }

    return payload.data;
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    if (error?.name === 'AbortError') {
      throw new ApiError(
        'Request timed out. Check that the FastAPI server is running and reachable.',
        'TIMEOUT'
      );
    }
    throw new ApiError(
      `Cannot connect to the parking server at ${getBaseUrl()}. Check your network and src/config.js.`,
      'NETWORK_ERROR'
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cleanly normalize plate strings for comparison without altering backend logic.
 */
export function normalizePlate(plate) {
  return String(plate || '').trim().toUpperCase();
}

/**
 * Pick the most relevant vehicle record from `/api/vehicles`:
 * prefer an active "Inside" record, otherwise pick the latest record.
 */
function selectBestVehicleRecord(matches) {
  if (!matches.length) return null;
  const activeInside = matches.filter(
    (item) => String(item.status || '').trim().toLowerCase() === 'inside'
  );
  if (activeInside.length > 0) {
    return activeInside[activeInside.length - 1];
  }
  return matches[matches.length - 1];
}

/**
 * Fetch all vehicle records from FastAPI `GET /api/vehicles`.
 */
export async function fetchAllVehicles() {
  const data = await requestJson('/api/vehicles');
  return Array.isArray(data?.records) ? data.records : [];
}

/**
 * Fetch a single fee record from FastAPI `GET /api/fees/{fee_id}`.
 */
export async function fetchFeeById(feeId) {
  if (feeId === null || feeId === undefined || feeId === '') {
    throw new ApiError('No fee ID is associated with this parking session.', 'MISSING_FEE_ID');
  }
  return requestJson(`/api/fees/${encodeURIComponent(String(feeId).trim())}`);
}

/**
 * Look up a vehicle by registration/plate number via FastAPI.
 * Also retrieves the corresponding fee record when `fee_id` is available.
 */
export async function lookupVehicleByPlate(plateNumber) {
  const targetPlate = normalizePlate(plateNumber);
  if (!targetPlate) {
    throw new ApiError('Please enter a valid vehicle registration number.', 'VALIDATION_ERROR');
  }

  const records = await fetchAllVehicles();
  const matches = records.filter(
    (record) => normalizePlate(record.plate_number) === targetPlate
  );

  const vehicle = selectBestVehicleRecord(matches);
  if (!vehicle) {
    throw new ApiError(
      `No parking session found for "${targetPlate}". Please check the plate number and try again.`,
      'VEHICLE_NOT_FOUND',
      404
    );
  }

  let fee = null;
  if (vehicle.fee_id) {
    try {
      fee = await fetchFeeById(vehicle.fee_id);
    } catch {
      fee = null;
    }
  }

  return buildSessionPayload(vehicle, fee);
}

/**
 * Parse a raw QR code string into normalized identifiers without side effects.
 * Supports:
 * - Plain plate number or numeric ID: "ABC-123" or "5"
 * - JSON string: {"plate_number": "ABC-123", "fee_id": 5, "id": 5}
 * - URL/query string: "https://.../fee?plate=ABC-123&fee_id=5"
 */
export function parseQrPayload(rawQrValue) {
  const raw = String(rawQrValue || '').trim();
  if (!raw) {
    throw new ApiError('Scanned QR code is empty.', 'INVALID_QR');
  }

  let plateNumber = '';
  let feeId = '';
  let vehicleRecordId = '';

  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      plateNumber = parsed.plate_number || parsed.plate || parsed.vehicle_number || '';
      feeId = parsed.fee_id || parsed.feeId || '';
      vehicleRecordId = parsed.vehicle_record_id || parsed.record_id || parsed.id || '';
    } catch {
      throw new ApiError('QR code contains invalid JSON data.', 'INVALID_QR');
    }
  } else if (raw.includes('=') || raw.startsWith('http://') || raw.startsWith('https://')) {
    const queryPart = raw.includes('?') ? raw.split('?')[1] : raw;
    const params = new URLSearchParams(queryPart);
    plateNumber =
      params.get('plate_number') ||
      params.get('plate') ||
      params.get('vehicle_number') ||
      '';
    feeId = params.get('fee_id') || params.get('feeId') || '';
    vehicleRecordId = params.get('vehicle_record_id') || params.get('id') || '';
  } else if (/^\d+$/.test(raw)) {
    feeId = raw;
    vehicleRecordId = raw;
  } else {
    plateNumber = raw;
  }

  const scannedId = String(plateNumber || feeId || vehicleRecordId || raw).trim();
  if (!scannedId) {
    throw new ApiError(
      'QR code did not contain a recognizable vehicle number or ID.',
      'INVALID_QR'
    );
  }

  return {
    scannedId,
    plateNumber: plateNumber ? normalizePlate(plateNumber) : '',
    feeId: feeId !== '' ? String(feeId).trim() : '',
    vehicleRecordId: vehicleRecordId !== '' ? String(vehicleRecordId).trim() : '',
  };
}

/**
 * Parse a scanned QR code string and fetch the matching parking session from FastAPI.
 */
export async function lookupFromQrPayload(rawQrValue) {
  const { scannedId, plateNumber, feeId, vehicleRecordId } = parseQrPayload(rawQrValue);

  if (plateNumber) {
    const session = await lookupVehicleByPlate(plateNumber);
    if (feeId && (!session.feeId || String(session.feeId) !== String(feeId))) {
      const specificFee = await fetchFeeById(feeId);
      return buildSessionPayload(session.rawVehicle, specificFee);
    }
    return session;
  }

  if (feeId || vehicleRecordId) {
    const records = await fetchAllVehicles();

    if (feeId) {
      try {
        const fee = await fetchFeeById(feeId);
        const matchedVehicle =
          records.find((r) => String(r.fee_id) === String(fee.id)) ||
          selectBestVehicleRecord(
            records.filter(
              (r) => normalizePlate(r.plate_number) === normalizePlate(fee.plate_number)
            )
          ) ||
          null;
        return buildSessionPayload(matchedVehicle, fee);
      } catch (error) {
        if (!vehicleRecordId || error?.status !== 404) {
          throw error;
        }
      }
    }

    if (vehicleRecordId) {
      const matchedByRecord = records.find(
        (r) => String(r.id) === String(vehicleRecordId)
      );
      if (matchedByRecord) {
        let fee = null;
        if (matchedByRecord.fee_id) {
          try {
            fee = await fetchFeeById(matchedByRecord.fee_id);
          } catch {
            fee = null;
          }
        }
        return buildSessionPayload(matchedByRecord, fee);
      }
    }

    throw new ApiError(
      `No parking session found for scanned ID "${scannedId}".`,
      'VEHICLE_NOT_FOUND',
      404
    );
  }

  throw new ApiError(
    'QR code did not contain a recognizable vehicle number or fee ID.',
    'INVALID_QR'
  );
}

/**
 * Refresh an existing parking session from FastAPI without any local calculation.
 */
export async function refreshParkingSession({ plateNumber, feeId }) {
  if (plateNumber) {
    return lookupVehicleByPlate(plateNumber);
  }
  if (feeId) {
    const fee = await fetchFeeById(feeId);
    return buildSessionPayload(null, fee);
  }
  throw new ApiError('Missing vehicle or fee identifier to refresh.', 'VALIDATION_ERROR');
}

/**
 * Trigger payment on the FastAPI backend via `POST /api/fees/{fee_id}/pay`.
 */
export async function initiatePayment(feeId) {
  if (!feeId) {
    throw new ApiError('No fee ID found for this parking session.', 'MISSING_FEE_ID');
  }

  const updatedFee = await requestJson(`/api/fees/${encodeURIComponent(String(feeId))}/pay`, {
    method: 'POST',
    headers: PAYMENT_DEMO_HEADERS,
    body: JSON.stringify(PAYMENT_DEMO_PAYLOAD),
  });

  const normalizedPayment = String(updatedFee?.payment_status || '').trim().toLowerCase();
  const status = normalizedPayment === 'paid' ? 'Success' : 'Pending';

  return {
    status,
    fee: updatedFee,
    message:
      status === 'Success'
        ? 'Your parking fee has been paid and verified by the server.'
        : 'Payment is currently pending confirmation from the server.',
  };
}

/**
 * Check live payment status from FastAPI `GET /api/fees/{fee_id}`.
 */
export async function checkPaymentStatus(feeId) {
  const fee = await fetchFeeById(feeId);
  const rawStatus = String(fee?.payment_status || '').trim().toLowerCase();
  const status = rawStatus === 'paid' ? 'Success' : 'Pending';
  return {
    status,
    fee,
    message:
      status === 'Success'
        ? 'Payment confirmed. You may proceed to exit.'
        : 'Payment is still marked Unpaid on the server.',
  };
}

/**
 * Combine raw backend `vehicle` and `fee` responses into a consistent UI object.
 * Strictly reads backend-supplied values with zero local calculations.
 */
export function buildSessionPayload(vehicle, fee) {
  const v = vehicle || {};
  const f = fee || {};

  const hasValue = (val) => val !== null && val !== undefined && val !== '';

  return {
    vehicleRecordId: f.vehicle_record_id ?? (hasValue(v.id) ? v.id : null),
    feeId: f.id ?? (hasValue(v.fee_id) ? v.fee_id : null),
    plateNumber: f.plate_number || v.plate_number || '',
    province: v.province || null,
    vehicleType: f.vehicle_type || v.vehicle_type || '',
    assignedSlot: v.assigned_slot || '',
    parkingStatus: v.status || '',
    entryTime: f.entry_time || v.entry_time || '',
    exitTime: hasValue(f.exit_time) ? f.exit_time : hasValue(v.exit_time) ? v.exit_time : null,
    assessmentTime: hasValue(f.assessment_time)
      ? f.assessment_time
      : hasValue(v.assessment_time)
        ? v.assessment_time
        : null,
    durationMinutes: hasValue(f.duration_minutes)
      ? Number(f.duration_minutes)
      : hasValue(v.duration_minutes)
        ? Number(v.duration_minutes)
        : null,
    rateBaseFee: hasValue(f.rate_base_fee) ? Number(f.rate_base_fee) : null,
    rateAdditionalHourly: hasValue(f.rate_additional_hourly)
      ? Number(f.rate_additional_hourly)
      : null,
    baseFee: hasValue(f.base_fee)
      ? Number(f.base_fee)
      : hasValue(v.base_fee)
        ? Number(v.base_fee)
        : null,
    additionalHours: hasValue(f.additional_hours)
      ? Number(f.additional_hours)
      : hasValue(v.additional_hours)
        ? Number(v.additional_hours)
        : null,
    additionalFee: hasValue(f.additional_fee)
      ? Number(f.additional_fee)
      : hasValue(v.additional_fee)
        ? Number(v.additional_fee)
        : null,
    totalFee: hasValue(f.total_fee)
      ? Number(f.total_fee)
      : hasValue(v.total_fee)
        ? Number(v.total_fee)
        : null,
    paymentStatus: f.payment_status || v.payment_status || 'Unpaid',
    rawVehicle: vehicle,
    rawFee: fee,
  };
}

/**
 * Display-only formatters (no fee calculation).
 */
export function formatCurrency(amount) {
  if (amount === null || amount === undefined || amount === '' || Number.isNaN(Number(amount))) {
    return 'Pending Assessment';
  }
  const num = Number(amount);
  const formatted = Number.isInteger(num) ? String(num) : num.toFixed(2);
  return `${CURRENCY_LABEL} ${formatted}`;
}

export function formatDuration(durationMinutes) {
  if (
    durationMinutes === null ||
    durationMinutes === undefined ||
    durationMinutes === '' ||
    Number.isNaN(Number(durationMinutes))
  ) {
    return 'Pending Assessment';
  }
  const total = Math.max(0, Math.floor(Number(durationMinutes)));
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  if (hours > 0) {
    return `${hours}h ${mins}m (${total} min)`;
  }
  return `${mins} min`;
}

export function formatVehicleType(vehicleType) {
  if (!vehicleType) return 'Not available';
  const text = String(vehicleType).trim();
  return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
}
