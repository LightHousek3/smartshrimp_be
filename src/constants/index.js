const httpStatus = require('./httpStatus');
const messages = require('./messages');
const INVENTORY_LABEL_LIMITS = require('./inventoryLabel');
const INVENTORY_LABEL_PROMPT = require('./inventoryLabelPrompt');
const NOTIFICATION_TYPE = require('./notificationType');
// Re-export Prisma enums directly: aliases preserve the existing public imports.
const {
    FarmStatus: FARM_STATUS,
    PondStatus: POND_STATUS,
    PondType: POND_TYPE,
    SeasonStatus: SEASON_STATUS,
    AccountRole: ACCOUNT_ROLE,
    AccountStatus: ACCOUNT_STATUS,
    PersonnelRole: PERSONNEL_ROLE,
    ShrimpType: SHRIMP_TYPE,
    HealthStatus: HEALTH_STATUS,
} = require('@prisma/client');

// Shared by the technician list validator and service; keep cursor bounds at the boundary.
const ASSIGNED_SEASON_LIMITS = Object.freeze({
    MIN_PAGE_SIZE: 10,
    DEFAULT_PAGE_SIZE: 20,
    MAX_PAGE_SIZE: 50,
    SEARCH_LENGTH: 255,
    CURSOR_LENGTH: 1000,
});
const {
    DISEASE_CASE_STATUS,
    CASE_SEVERITIES,
    TECHNICIAN_RESPONSE_TYPES,
    CASE_LIMITS,
} = require('./diseaseCase');
const HARVEST_ERROR_CODE = Object.freeze({
    TIME_NOT_AFTER_LATEST: 'HARVEST_TIME_NOT_AFTER_LATEST',
    FINAL_BEFORE_MATERIAL_USE: 'HARVEST_FINAL_BEFORE_MATERIAL_USE',
    PARTIAL_COUNT_REQUIRED: 'HARVEST_PARTIAL_COUNT_REQUIRED',
    FINAL_COUNT_REQUIRED: 'HARVEST_FINAL_COUNT_REQUIRED',
    SIZE_REQUIRED: 'HARVEST_SIZE_REQUIRED',
    INVALID_QUANTITY: 'HARVEST_INVALID_QUANTITY',
    FINAL_REASON_REQUIRED: 'HARVEST_FINAL_REASON_REQUIRED',
    DISEASE_ACTIVE: 'HARVEST_DISEASE_ACTIVE',
    POPULATION_UNKNOWN: 'HARVEST_POPULATION_UNKNOWN',
    POPULATION_MISMATCH: 'HARVEST_POPULATION_MISMATCH',
    WITHDRAWAL_UNKNOWN: 'HARVEST_WITHDRAWAL_UNKNOWN',
    WITHDRAWAL_ACTIVE: 'HARVEST_WITHDRAWAL_ACTIVE',
    VARIANCE_REASON_REQUIRED: 'HARVEST_VARIANCE_REASON_REQUIRED',
    SIZE_OUT_OF_RANGE: 'HARVEST_SIZE_OUT_OF_RANGE',
    PRICE_OUT_OF_RANGE: 'HARVEST_PRICE_OUT_OF_RANGE',
});
// Withdrawal checks depend on material declarations and recorded execution snapshots.
const deferredPriceEnabled = (process.env.HARVEST_DEFERRED_PRICE_ENABLED ?? 'true') === 'true';
const HARVEST_POLICY = Object.freeze({
    withdrawalEnabled: true,
    populationCorrectionEnabled: (process.env.HARVEST_POPULATION_CORRECTION_ENABLED ?? 'true') === 'true',
    speciesThresholdsEnabled: (process.env.HARVEST_SPECIES_THRESHOLDS_ENABLED ?? 'true') === 'true',
    deferredPriceEnabled,
    priceConfirmationEnabled: deferredPriceEnabled || process.env.HARVEST_PRICE_CONFIRMATION_ENABLED === 'true',
    priceReminderEnabled: (process.env.HARVEST_PRICE_REMINDER_ENABLED ?? 'true') === 'true',
});
const HARVEST_LIMITS = Object.freeze({
    noteMaxLength: 500,
    legacyNoteMaxLength: 5000,
    biomassDeviationRatio: 0.2,
    sizeMinPerKg: 1,
    sizeMaxPerKg: 10000,
    usualSizeMinPerKg: 10,
    usualSizeMaxPerKg: 500,
    priceMinPerKg: 10000,
    priceMaxPerKg: 1000000,
});

const HARVEST_SPECIES_THRESHOLDS = Object.freeze({
    WHITELEG: {
        size: { min: 10, usualMin: 20, usualMax: 150, max: 500 },
        price: { usualMin: 70000, usualMax: 250000 },
        docWarningThrough: 35,
    },
    BLACK_TIGER: {
        size: { min: 4, usualMin: 10, usualMax: 65, max: 200 },
        price: { usualMin: 120000, usualMax: 450000 },
        docWarningThrough: 55,
    },
});

// Advisory defaults, not harvest eligibility rules. Approximate months as 30 days.
// FAO: whiteleg partial harvest commonly starts after 3 months;
// black tiger grow-out typically lasts 4–5 months with water exchange.
// https://www.fao.org/fishery/docs/DOCUMENT/aquaculture/CulturedSpecies/file/en/en_whitelegshrimp.htm
// https://www.fao.org/fishery/docs/CDrom/aquaculture/I1129m/file/en/en_gianttigerprawn.htm
const harvestWarningDays = (name, fallback) => {
    const value = process.env[name];
    if (value == null || value.trim() === '') return fallback;
    const days = Number(value);
    return Number.isSafeInteger(days) && days >= 0 ? days : fallback;
};
const SHRIMP_CULTIVATION = Object.freeze({
    WHITELEG: Object.freeze({
        typicalHarvestMinDays: harvestWarningDays('HARVEST_WHITELEG_WARNING_MIN_DAYS', 90),
    }),
    BLACK_TIGER: Object.freeze({
        typicalHarvestMinDays: harvestWarningDays('HARVEST_BLACK_TIGER_WARNING_MIN_DAYS', 120),
    }),
});

const DASHBOARD_PERIOD = Object.freeze({
    THIS_MONTH: 'THIS_MONTH',
    LAST_MONTH: 'LAST_MONTH',
    SIX_MONTHS: 'SIX_MONTHS',
    YEAR: 'YEAR',
    CUSTOM: 'CUSTOM',
});

const ALERT_KIND = Object.freeze({
    CASE_OPEN: 'CASE_OPEN',
    URGENT_TASK: 'URGENT_TASK',
    PENDING_TREATMENT: 'PENDING_TREATMENT',
    PENDING_PRODUCTION: 'PENDING_PRODUCTION',
    LOW_STOCK: 'LOW_STOCK',
    IN_TREATMENT: 'IN_TREATMENT',
    MONITORING: 'MONITORING',
});

const VERIFICATION_PURPOSE = {
    ACCOUNT_ACTIVATION: 'ACCOUNT_ACTIVATION',
    PASSWORD_RESET: 'PASSWORD_RESET',
};

// Measurement limits match the precision/scale of the pond database columns.
const POND_LIMITS = Object.freeze({
    NAME: 255,
    AREA_M2: 9999999999.99,
    DEPTH_M: 9999.99,
    VOLUME_M3: 999999999999.99,
});
const POND_PAGINATION = Object.freeze({
    DEFAULT_PAGE: 1,
    DEFAULT_LIMIT: 20,
    MAX_LIMIT: 100,
});
// Business rule: planning and active seasons reserve the pond, regardless of readiness.
const OPEN_SEASON_STATUSES = Object.freeze([SEASON_STATUS.PLANNING, SEASON_STATUS.ACTIVE]);

const TASK_OPEN_STATUSES = Object.freeze(['PENDING', 'IN_PROGRESS']);
const TASK_STATUSES = Object.freeze([...TASK_OPEN_STATUSES, 'COMPLETED', 'CANCELLED']);
const TASK_LIMITS = Object.freeze({
    TITLE: 255,
    DESCRIPTION: 500,
    CANCELLATION_REASON: 500,
    EVIDENCE_IMAGES: 5,
    EVIDENCE_URL: 2048,
    DEADLINE_LEAD_MS: 10 * 60 * 1000,
});

const OPERATION_TYPE = {
    FEEDING: 'FEEDING',
    MINERAL: 'MINERAL',
    CHEMICAL: 'CHEMICAL',
    MEDICINE: 'MEDICINE',
    OTHER: 'OTHER',
};

const OPERATION_STATUS = {
    PLANNED: 'PLANNED',
    COMPLETED: 'COMPLETED',
    CANCELLED: 'CANCELLED',
};

const PRODUCT_CATEGORY = Object.freeze({
    FEED: 'FEED',
    MEDICINE: 'MEDICINE',
    MINERAL: 'MINERAL',
    CHEMICAL: 'CHEMICAL',
    OTHER: 'OTHER',
});

const PRODUCT_UNIT = Object.freeze({
    KG: 'KG',
    G: 'G',
    L: 'L',
    ML: 'ML',
    PACK: 'PACK',
    BOTTLE: 'BOTTLE',
});

const CONVERSION_UNIT = Object.freeze({
    MG: 'MG',
    G: 'G',
    KG: 'KG',
    ML: 'ML',
    L: 'L',
});
const BOTTLE_CONVERSION_UNITS = Object.freeze([CONVERSION_UNIT.ML, CONVERSION_UNIT.L]);

const INVENTORY_TRANSACTION_TYPE = Object.freeze({
    STOCK_IN: 'STOCK_IN',
    ADJUSTMENT_IN: 'ADJUSTMENT_IN',
    ADJUSTMENT_OUT: 'ADJUSTMENT_OUT',
    STOCK_OUT: 'STOCK_OUT',
});

const OWNER_INVENTORY_TRANSACTION_TYPES = Object.freeze([
    INVENTORY_TRANSACTION_TYPE.STOCK_OUT,
    INVENTORY_TRANSACTION_TYPE.STOCK_IN,
    INVENTORY_TRANSACTION_TYPE.ADJUSTMENT_IN,
    INVENTORY_TRANSACTION_TYPE.ADJUSTMENT_OUT,
]);

const PRODUCT_STOCK_STATUS = Object.freeze({
    ALL: 'ALL',
    LOW: 'LOW',
});

const PRODUCT_ARCHIVE_STATUS = Object.freeze({
    ACTIVE: 'ACTIVE',
    ARCHIVED: 'ARCHIVED',
    ALL: 'ALL',
});

const PRODUCT_STATUS = Object.freeze({
    ACTIVE: 'ACTIVE',
    INACTIVE: 'INACTIVE',
});

const INVENTORY_LIMITS = Object.freeze({
    MAX_BALANCE_QUANTITY: '99999999999.999999999',
    MAX_TRANSACTION_AMOUNT: '9999999999999999.99',
    CREATE_TRANSACTION_TIMEOUT_MS: 15_000,
    SCHEMA_CACHE_MS: 30000,
});

const PRODUCT_REGULATORY_TYPE = Object.freeze({
    FEED: 'feed',
    ENVIRONMENT: 'environment',
    DUAL_PURPOSE: 'dual_purpose',
    MEDICINE: 'medicine',
});

const DOSE_BASIS = {
    FIXED_QUANTITY: 'FIXED_QUANTITY',
    PER_KG_BIOMASS: 'PER_KG_BIOMASS',
    PERCENT_BIOMASS: 'PERCENT_BIOMASS',
    PER_M3_WATER: 'PER_M3_WATER',
};

const PROTOCOL_TYPE = Object.freeze({
    PRODUCTION: 'PRODUCTION',
    TREATMENT: 'TREATMENT',
});
const PROTOCOL_STATUS = Object.freeze({
    DRAFT: 'DRAFT',
    PENDING_APPROVAL: 'PENDING_APPROVAL',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
    SUPERSEDED: 'SUPERSEDED',
    CANCELLED: 'CANCELLED',
    ABORTED: 'ABORTED',
    ACTIVE: 'ACTIVE',
    PAUSED: 'PAUSED',
    COMPLETED: 'COMPLETED',
});

const PRODUCTION_PROTOCOL_EDITABLE_STATUSES = ['DRAFT', 'REJECTED'];
const PRODUCTION_PROTOCOL_IN_PROGRESS_STATUSES = [
    ...PRODUCTION_PROTOCOL_EDITABLE_STATUSES,
    'PENDING_APPROVAL',
];
const PRODUCTION_PROTOCOL_WRITABLE_SEASONS = [SEASON_STATUS.PLANNING, SEASON_STATUS.ACTIVE];
const PRODUCTION_PROTOCOL_UNITS = ['KG', 'G', 'L', 'ML', 'PACK', 'BOTTLE'];
const PRODUCTION_PROTOCOL_LIMITS = Object.freeze({
    defaultDueAtMinutes: 30,
    minDueAtMinutes: 10,
    stages: 120,
    items: 1000,
    workerBatch: 20,
    materialOptions: 50,
    biomassMaxAgeHours: 168,
    structureVersion: 1,
    maxDoc: 2147483647,
});

/** Apply the culture-day biomass boundary separately from fixed-quantity feeding rules. */
const allowedProductionProtocolDoseBases = (operationType, offset) => {
    if ([OPERATION_TYPE.FEEDING, OPERATION_TYPE.MEDICINE].includes(operationType)) {
        // API offsets are zero-based; the persisted DOC 30 boundary is offset 29.
        return offset >= 29
            ? [DOSE_BASIS.FIXED_QUANTITY, DOSE_BASIS.PERCENT_BIOMASS, DOSE_BASIS.PER_KG_BIOMASS]
            : [DOSE_BASIS.FIXED_QUANTITY];
    }
    if (operationType === OPERATION_TYPE.OTHER && offset >= 30) {
        return Object.values(DOSE_BASIS);
    }

    return [DOSE_BASIS.FIXED_QUANTITY, DOSE_BASIS.PER_M3_WATER];
};

const SCHEDULE_CANCELLATION_TYPE = {
    CALCULATION_CHANGED: 'CALCULATION_CHANGED',
    PROTOCOL_SUPERSEDED: 'PROTOCOL_SUPERSEDED',
    TREATMENT_ABORTED: 'TREATMENT_ABORTED',
    SEASON_CANCELLED: 'SEASON_CANCELLED',
    SEASON_COMPLETED: 'SEASON_COMPLETED',
    MANUAL_CORRECTION: 'MANUAL_CORRECTION',
};

// RAG query status and document upload rules
const RAG_STATUS = {
    ANSWERED: 'ANSWERED',
    NO_SOURCE: 'NO_SOURCE',
    LOW_MATCH: 'LOW_MATCH',
    ERROR: 'ERROR',
};
const RAG_DOCUMENT_STATUS = Object.freeze({
    UPLOADING: 'UPLOADING',
    PENDING: 'PENDING',
    PROCESSING: 'PROCESSING',
    READY: 'READY',
    FAILED: 'FAILED',
    DELETING: 'DELETING',
    DELETE_FAILED: 'DELETE_FAILED',
});
const RAG_DOCUMENT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const RAG_DOCUMENT_ASSET_FOLDER = 'smartshrimp/documents';
const RAG_DOCUMENT_EXTENSIONS = ['.pdf', '.docx', '.md', '.txt'];
const RAG_DOCUMENT_CATEGORIES = Object.freeze(['Kỹ thuật nuôi', 'Bệnh trên tôm', 'Khác']);
// Cloudinary accepts upload signatures for one hour; allow an extra ten minutes for in-flight uploads.
const RAG_UPLOAD_SIGNATURE_TTL_MS = 60 * 60 * 1000;
const RAG_UPLOAD_CLEANUP_DELAY_MS = RAG_UPLOAD_SIGNATURE_TTL_MS + 10 * 60 * 1000;

const RAG_DOCUMENT_ERRORS = Object.freeze({
    RAG_SOURCE_MISSING: {
        status: httpStatus.NOT_FOUND,
        message: messages.RAG_DOCUMENT_ERRORS.RAG_SOURCE_MISSING,
    },
    RAG_STORAGE_AUTH: {
        status: httpStatus.SERVICE_UNAVAILABLE,
        message: messages.RAG_DOCUMENT_ERRORS.RAG_STORAGE_AUTH,
    },
    RAG_STORAGE_TIMEOUT: {
        status: httpStatus.GATEWAY_TIMEOUT,
        message: messages.RAG_DOCUMENT_ERRORS.RAG_STORAGE_TIMEOUT,
    },
    RAG_STORAGE_UNAVAILABLE: {
        status: httpStatus.SERVICE_UNAVAILABLE,
        message: messages.RAG_DOCUMENT_ERRORS.RAG_STORAGE_UNAVAILABLE,
    },
    RAG_INVALID_CONTENT: {
        status: httpStatus.BAD_REQUEST,
        message: messages.RAG_DOCUMENT_ERRORS.RAG_INVALID_CONTENT,
    },
    RAG_INGESTION_TIMEOUT: {
        status: httpStatus.GATEWAY_TIMEOUT,
        message: messages.RAG_DOCUMENT_ERRORS.RAG_INGESTION_TIMEOUT,
    },
    RAG_INGESTION_FAILED: {
        status: httpStatus.SERVICE_UNAVAILABLE,
        message: messages.RAG_DOCUMENT_ERRORS.RAG_INGESTION_FAILED,
    },
    RAG_REUPLOAD_FILE_MISMATCH: {
        status: httpStatus.BAD_REQUEST,
        message: messages.RAG_DOCUMENT_ERRORS.RAG_REUPLOAD_FILE_MISMATCH,
    },
});

/**
 * Operational alert thresholds used by water-log notifications and statistics.
 * Bounds are inclusive; null means that side is unbounded. Database physical limits remain separate.
 * Draft values (2026-10-08) require domain review before production use, including confirmation
 * of whether nh3_mg_l represents free ammonia or total ammonia nitrogen.
 */

// Keys match the persisted shrimp-type enum.
const WATER_THRESHOLDS = {
    WHITELEG: {
        // Whiteleg shrimp (Litopenaeus vannamei).
        temperatureC: { min: 25, max: 33, unit: '°C' },
        ph: { min: 7.5, max: 8.5, unit: 'pH' },
        dissolvedOxygenMgL: { min: 4.0, max: null, unit: 'mg/L' },
        salinityPpt: { min: 10, max: 30, unit: 'ppt' },
        nh3MgL: { min: null, max: 0.1, unit: 'mg/L' },
        no2MgL: { min: null, max: 0.5, unit: 'mg/L' },
        alkalinityMgLCaCO3: { min: 100, max: 250, unit: 'mg/L CaCO3' },
        h2sMgL: { min: null, max: 0.05, unit: 'mg/L' },
    },
    BLACK_TIGER: {
        // Black tiger shrimp (Penaeus monodon).
        temperatureC: { min: 26, max: 32, unit: '°C' },
        ph: { min: 7.5, max: 8.5, unit: 'pH' },
        dissolvedOxygenMgL: { min: 4.0, max: null, unit: 'mg/L' },
        salinityPpt: { min: 10, max: 30, unit: 'ppt' },
        nh3MgL: { min: null, max: 0.1, unit: 'mg/L' },
        no2MgL: { min: null, max: 0.5, unit: 'mg/L' },
        alkalinityMgLCaCO3: { min: 100, max: 250, unit: 'mg/L CaCO3' },
        h2sMgL: { min: null, max: 0.05, unit: 'mg/L' },
    },
};

// New measurements need matching entries here and in WATER_THRESHOLDS.
const THRESHOLD_FIELD_MAP = {
    temperatureC: 'temperatureC',
    ph: 'ph',
    dissolvedOxygenMgL: 'dissolvedOxygenMgL',
    salinityPpt: 'salinityPpt',
    nh3MgL: 'nh3MgL',
    no2MgL: 'no2MgL',
    alkalinityMgLCaCO3: 'alkalinityMgLCaCO3',
    h2sMgL: 'h2sMgL',
};

const WATER_METRICS_POLICY_VERSION = 'water-v1';
const WATER_NOTE_MAX_LENGTH = 2000;
// Validation ranges stay unchanged; scale describes PostgreSQL storage precision.
const WATER_METRIC_DEFINITIONS = Object.freeze({
    temperatureC: { inputMin: 0, inputMax: 50, scale: 2 },
    ph: { inputMin: 0, inputMax: 14, scale: 2 },
    dissolvedOxygenMgL: { inputMin: 0, inputMax: null, scale: 3 },
    salinityPpt: { inputMin: 0, inputMax: null, scale: 3 },
    nh3MgL: { inputMin: 0, inputMax: null, scale: 5 },
    no2MgL: { inputMin: 0, inputMax: null, scale: 5 },
    alkalinityMgLCaCO3: { inputMin: 0, inputMax: null, scale: 2 },
    h2sMgL: { inputMin: 0, inputMax: null, scale: 5 },
});

/**
 * Compare recorded measurements against the species' inclusive alert bounds.
 * @param {string} shrimpType Species key matching the stored enum.
 * @param {Object} values Decimal or numeric measurements; null means unmeasured.
 * @returns {Array<Object>} Breached measurements with their direction, bounds and unit.
 */
const checkWaterThresholds = (shrimpType, values = {}) => {
    const thresholds = WATER_THRESHOLDS[shrimpType];
    if (!thresholds) {
        throw new Error(`Unknown shrimp type for water thresholds: ${shrimpType}`);
    }
    const exceeded = [];
    for (const [field, key] of Object.entries(THRESHOLD_FIELD_MAP)) {
        const raw = values[field];
        if (raw === null || raw === undefined || raw === '') continue; // Skip unmeasured metrics.
        const value = Number(raw);
        if (Number.isNaN(value)) continue;
        const { min, max, unit } = thresholds[key];
        if ((min !== null && value < min) || (max !== null && value > max)) {
            const direction = min !== null && value < min ? 'below_min' : 'above_max';
            exceeded.push({ field, direction, value, min, max, unit });
        }
    }
    return exceeded;
};

module.exports = {
    ...require('./technicianDashboard'),
    ...require('./aiDiagnosis'),
    FARM_STATUS,
    INVENTORY_LABEL_LIMITS,
    INVENTORY_LABEL_PROMPT,
    DISEASE_CASE_STATUS,
    CASE_SEVERITIES,
    TECHNICIAN_RESPONSE_TYPES,
    CASE_LIMITS,
    HARVEST_POLICY,
    HARVEST_SPECIES_THRESHOLDS,
    HARVEST_LIMITS,
    HARVEST_ERROR_CODE,
    SHRIMP_CULTIVATION,
    DASHBOARD_PERIOD,
    ALERT_KIND,
    RAG_STATUS,
    RAG_DOCUMENT_STATUS,
    RAG_DOCUMENT_MAX_FILE_BYTES,
    RAG_DOCUMENT_ASSET_FOLDER,
    RAG_DOCUMENT_EXTENSIONS,
    RAG_DOCUMENT_CATEGORIES,
    RAG_UPLOAD_SIGNATURE_TTL_MS,
    RAG_UPLOAD_CLEANUP_DELAY_MS,
    RAG_DOCUMENT_ERRORS,
    httpStatus,
    messages,
    ACCOUNT_ROLE,
    ASSIGNED_SEASON_LIMITS,
    ACCOUNT_STATUS,
    VERIFICATION_PURPOSE,
    SHRIMP_TYPE,
    SEASON_STATUS,
    POND_STATUS,
    POND_TYPE,
    POND_LIMITS,
    POND_PAGINATION,
    OPEN_SEASON_STATUSES,
    TASK_OPEN_STATUSES,
    TASK_STATUSES,
    TASK_LIMITS,
    PERSONNEL_ROLE,
    HEALTH_STATUS,
    OPERATION_TYPE,
    OPERATION_STATUS,
    DOSE_BASIS,
    PROTOCOL_TYPE,
    PROTOCOL_STATUS,
    PRODUCTION_PROTOCOL_EDITABLE_STATUSES,
    PRODUCTION_PROTOCOL_IN_PROGRESS_STATUSES,
    PRODUCTION_PROTOCOL_WRITABLE_SEASONS,
    PRODUCTION_PROTOCOL_UNITS,
    PRODUCTION_PROTOCOL_LIMITS,
    allowedProductionProtocolDoseBases,
    SCHEDULE_CANCELLATION_TYPE,
    NOTIFICATION_TYPE,
    WATER_THRESHOLDS,
    THRESHOLD_FIELD_MAP,
    WATER_METRIC_DEFINITIONS,
    WATER_METRICS_POLICY_VERSION,
    WATER_NOTE_MAX_LENGTH,
    checkWaterThresholds,
    PRODUCT_CATEGORY,
    PRODUCT_UNIT,
    CONVERSION_UNIT,
    BOTTLE_CONVERSION_UNITS,
    INVENTORY_TRANSACTION_TYPE,
    OWNER_INVENTORY_TRANSACTION_TYPES,
    PRODUCT_STOCK_STATUS,
    PRODUCT_ARCHIVE_STATUS,
    PRODUCT_STATUS,
    INVENTORY_LIMITS,
    PRODUCT_REGULATORY_TYPE,
};
