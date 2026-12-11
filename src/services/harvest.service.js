const { populationAvailable, recalculateHealthPopulations } = require('./seasonPopulation.service');
/**
 * Read immutable harvest history and record partial or final harvests for farm owners.
 * Writes coordinate through the season row lock; final harvest also completes the season.
 * The professional read projection is reserved for callers that already authorized their season.
 */
const { Prisma } = require('@prisma/client');
// The config entry point exposes settings; Prisma has a dedicated shared client.
const prisma = require('../config/prisma');
const config = require('../config');
const lifecycle = require('./protocolLifecycle.service');
const { ApiError } = require('../utils');
const {
    HARVEST_ERROR_CODE,
    HARVEST_POLICY,
    HARVEST_LIMITS,
    HARVEST_SPECIES_THRESHOLDS,
    messages,
    NOTIFICATION_TYPE,
    ACCOUNT_STATUS,
    PERSONNEL_ROLE,
    SHRIMP_CULTIVATION,
    PRODUCTION_PROTOCOL_LIMITS,
    DISEASE_CASE_STATUS,
    PROTOCOL_TYPE,
    PROTOCOL_STATUS,
} = require('../constants');
const M = messages.HARVEST;
const { emitNotification } = require('../realtime');
const withdrawal = require('./harvestWithdrawal.service');
const { readSources, populationMatches } = require('./seasonBiomass.service');

// Existing middleware exposes operational error codes without changing the envelope.
const validationError = (message, errorCode) => Object.assign(ApiError.badRequest(message), { errorCode });

const speciesThresholds = (season) =>
    HARVEST_POLICY.speciesThresholdsEnabled ? HARVEST_SPECIES_THRESHOLDS[season.shrimpType] : null;

const validateSpeciesSize = (size, season) => {
    const thresholds = speciesThresholds(season);
    if (!thresholds) return;
    const { min, max } = thresholds.size;
    if (size.lt(min) || size.gt(max)) {
        throw validationError(M.SIZE_OUT_OF_RANGE(min, max), HARVEST_ERROR_CODE.SIZE_OUT_OF_RANGE);
    }
};

/** Warn about an unusual size without blocking an otherwise eligible harvest. */
const harvestSizeWarning = (value, season) => {
    if (value == null) return null;
    const size = new Prisma.Decimal(value);
    const thresholds = speciesThresholds(season);
    if (thresholds) {
        const { usualMin, usualMax } = thresholds.size;
        return size.lt(usualMin) || size.gt(usualMax) ? M.SIZE_SPECIES_WARNING(usualMin, usualMax) : null;
    }
    return size.lt(HARVEST_LIMITS.usualSizeMinPerKg) || size.gt(HARVEST_LIMITS.usualSizeMaxPerKg)
        ? M.SIZE_WARNING(size.toString())
        : null;
};

/** A declared zero is distinct from a price that still needs to be confirmed. */
const harvestPriceWarning = (price, season) => {
    if (!HARVEST_POLICY.speciesThresholdsEnabled || price == null || price.isZero()) return null;
    const thresholds = speciesThresholds(season);
    if (!thresholds) return null;
    const { usualMin, usualMax } = thresholds.price;
    return price.lt(usualMin) || price.gt(usualMax) ? M.PRICE_WARNING : null;
};

/** Apply the same price limits to a new harvest and to a later price confirmation. */
const validatePrice = (price) => {
    if (!HARVEST_POLICY.speciesThresholdsEnabled || price == null || price.isZero()) return;
    if (price.lt(HARVEST_LIMITS.priceMinPerKg) || price.gt(HARVEST_LIMITS.priceMaxPerKg)) {
        throw validationError(M.PRICE_OUT_OF_RANGE, HARVEST_ERROR_CODE.PRICE_OUT_OF_RANGE);
    }
};

/**
 * Compare harvest quantities with eligible sampling evidence and preserve the pre-harvest basis when
 * replaying a partial harvest.
 */
const biomassDeviationWarning = async (tx, seasonId, input, replayed = false) => {
    const harvestedAt = new Date(input.harvestedAt);
    const source = (await readSources(tx, [seasonId], harvestedAt)).get(seasonId);
    if (!source?.recordedAt) return null;
    let latestPartialHarvestAt = source.latestPartialHarvestAt;
    if (replayed && input.harvestType === 'PARTIAL') {
        // The saved event must not invalidate its own pre-harvest evidence on retry.
        const [previous] = await tx.$queryRaw`SELECT max(harvested_at) AS at FROM harvest_events
            WHERE season_id = ${seasonId}::uuid AND harvest_type = 'partial'
                AND harvested_at < ${harvestedAt}`;
        latestPartialHarvestAt = previous?.at;
    }
    const population = source.estimatedPopulation ?? source.latestPopulation;
    if (
        !populationMatches(source) ||
        !(Number(source.estimatedBiomassKg) > 0) ||
        (latestPartialHarvestAt && source.recordedAt <= latestPartialHarvestAt) ||
        source.recordedAt > harvestedAt ||
        harvestedAt - source.recordedAt > PRODUCTION_PROTOCOL_LIMITS.biomassMaxAgeHours * 3600000 ||
        population == null ||
        !new Prisma.Decimal(population.toString()).gt(0)
    ) return null;
    const ownerTotal = new Prisma.Decimal(input.quantityCount ?? '0').add(
        input.harvestType === 'FINAL' ? '0' : input.estimatedRemainingCount,
    );
    const biomassPop = new Prisma.Decimal(population.toString());
    const difference = ownerTotal.sub(biomassPop).abs();
    if (!difference.gt(biomassPop.mul(HARVEST_LIMITS.biomassDeviationRatio))) return null;
    const percent = difference.div(biomassPop).mul(100).toDecimalPlaces(1).toString();
    const date = source.recordedAt.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    return M.BIOMASS_DEVIATION(percent, date);
};

// Use the supplied client so ownership checks and row locks share the caller's transaction.
const scope = async (tx, ownerId, seasonId, write = false) => {
    // Lock the aggregate only for writes, coordinating completion with season updates.
    if (write)
        await tx.$queryRaw`SELECT s.id FROM aquaculture_seasons s
        JOIN ponds p ON p.id = s.pond_id JOIN farms f ON f.id = p.farm_id
        WHERE s.id = ${seasonId}::uuid AND f.owner_id = ${ownerId}::uuid FOR UPDATE OF s`;
    const season = await tx.aquacultureSeason.findFirst({
        where: { id: seasonId, pond: { farm: { ownerId } } },
        select: {
            id: true,
            name: true,
            status: true,
            shrimpType: true,
            stockingDate: true,
            initialQuantity: true,
            pond: { select: { id: true, name: true, farm: { select: { id: true, name: true } } } },
        },
    });
    if (!season) throw ApiError.notFound(M.NOT_FOUND);
    return season;
};

// BigInt counts become strings for lossless JSON serialization; decimals follow the numeric API contract.
const normalize = (row, season) => ({
    id: row.id,
    seasonId: row.season_id,
    harvestType: row.harvest_type.toUpperCase(),
    harvestedAt: row.harvested_at.toISOString(),
    quantityCount: row.quantity_count == null ? null : String(row.quantity_count),
    totalWeightKg: Number(row.total_weight_kg),
    avgSizePerKg: row.avg_size_per_kg == null ? null : Number(row.avg_size_per_kg),
    pricePerKg: row.price_per_kg == null ? null : Number(row.price_per_kg),
    totalRevenue: row.total_revenue == null ? null : Number(row.total_revenue),
    estimatedRemainingCount:
        row.estimated_remaining_count == null ? null : String(row.estimated_remaining_count),
    buyerName: row.buyer_name,
    buyerContact: row.buyer_contact,
    note: row.note,
    varianceReason: row.variance_reason || null,
    recordedBy: row.recorded_by,
    recorderName: row.recorder_name || null,
    createdAt: row.created_at.toISOString(),
    canConfirmPrice: HARVEST_POLICY.priceConfirmationEnabled && row.price_per_kg == null,
    speciesThresholdsEnabled: HARVEST_POLICY.speciesThresholdsEnabled,
    season: { id: season.id, name: season.name, status: season.status, pond: season.pond, shrimpType: season.shrimpType },
});

// harvest_events exists in SQL but has no Prisma delegate. All fragments below are
// static identifiers or Prisma-bound values, never interpolated request SQL.
const readRows = (tx, where, tail = Prisma.empty) =>
    tx.$queryRaw(Prisma.sql`
    SELECT h.*, a.full_name AS recorder_name FROM harvest_events h
    JOIN accounts a ON a.id = h.recorded_by WHERE ${where} ${tail}`);

// Calendar-day age in Vietnam; stocking day has zero elapsed days.
const earlyHarvestWarning = (season, harvestedAt) => {
    const typicalDays = SHRIMP_CULTIVATION[season.shrimpType]?.typicalHarvestMinDays;
    if (!season.stockingDate || typicalDays == null) return null;
    const day = new Date(new Date(harvestedAt).getTime() + 7 * 3600000).toISOString().slice(0, 10);
    const days = Math.floor((new Date(`${day}T00:00:00Z`) - season.stockingDate) / 86400000);
    const thresholds = speciesThresholds(season);
    if (thresholds) {
        return days >= 0 && days <= thresholds.docWarningThrough ? M.DOC_WARNING(days) : null;
    }
    return days < typicalDays ? messages.HARVEST.EARLY_WARNING(days, typicalDays) : null;
};

/**
 * Detect unresolved cases or unfinished treatments that restrict harvest.
 * A final harvest requires a reason when a blocker is present.
 */
const hasDiseaseBlocker = async (tx, seasonId) => {
    const activeCase = await tx.diseaseCase.findFirst({
        where: { seasonId, status: { not: DISEASE_CASE_STATUS.RESOLVED } },
        select: { id: true },
    });
    if (activeCase) return true;
    // An unfinished treatment remains a restriction even if its linked case was closed.
    const treatment = await tx.protocol.findFirst({
        where: { seasonId, protocolType: PROTOCOL_TYPE.TREATMENT,
            status: { in: [PROTOCOL_STATUS.APPROVED, PROTOCOL_STATUS.ACTIVE, PROTOCOL_STATUS.PAUSED] } },
        select: { id: true },
    });
    return Boolean(treatment);
};

/**
 * Read the Owner's filtered history, totals and population preview.
 * RepeatableRead keeps page rows and aggregates on the same database snapshot.
 */
const list = (ownerId, seasonId, query = {}) =>
    prisma.$transaction(
        async (tx) => {
            const season = await scope(tx, ownerId, seasonId);
            // Only the population preview uses populationAt; history filters and totals stay independent.
            const { limit = 20, cursor, harvestType, from, to, populationAt = new Date() } = query;
            const where = Prisma.sql`h.season_id = ${seasonId}::uuid
        ${harvestType ? Prisma.sql`AND h.harvest_type = ${harvestType.toLowerCase()}::harvest_type` : Prisma.empty}
        ${from ? Prisma.sql`AND h.harvested_at >= ${from}` : Prisma.empty}
        ${to ? Prisma.sql`AND h.harvested_at <= ${to}` : Prisma.empty}`;
            let cursorFilter = Prisma.empty;
            if (cursor) {
                // A cursor must belong to this season and match the current filters.
                const [anchor] = await readRows(
                    tx,
                    Prisma.sql`${where} AND h.id = ${cursor}::uuid`,
                );
                if (!anchor) throw ApiError.badRequest(M.INVALID_CURSOR);
                // Compare in PostgreSQL to retain microseconds lost by JavaScript Date.
                cursorFilter = Prisma.sql`AND (h.harvested_at, h.id) <
            (SELECT harvested_at, id FROM harvest_events WHERE id = ${cursor}::uuid)`;
            }
            // Fetch one extra row to detect another page without a separate existence query.
            const rows = await readRows(
                tx,
                Prisma.sql`${where} ${cursorFilter}`,
                Prisma.sql`ORDER BY h.harvested_at DESC, h.id DESC LIMIT ${limit + 1}`,
            );
            // Totals describe the full filtered result, regardless of the current cursor.
            const [totals] = await tx.$queryRaw(Prisma.sql`SELECT count(*)::int AS count,
        coalesce(sum(h.total_weight_kg), 0) AS weight,
        coalesce(sum(h.total_revenue), 0) AS revenue,
        count(*) FILTER (WHERE h.total_revenue IS NULL)::int AS unpriced_harvests,
        ${populationAvailable(season, populationAt)} AS available
        FROM harvest_events h WHERE ${where}`);
            const items = rows.slice(0, limit).map((row) => normalize(row, season));
            const hasNextPage = rows.length > limit;
            const withdrawalState = await withdrawal.readWithdrawal(tx, seasonId, populationAt);
            const populationCorrectionEnabled = HARVEST_POLICY.populationCorrectionEnabled;
            const finalReasonRequired = !populationCorrectionEnabled && season.status === 'ACTIVE'
                && await hasDiseaseBlocker(tx, seasonId);
            return {
                items,
                meta: {
                    limit,
                    totalResults: totals.count,
                    hasNextPage,
                    nextCursor: hasNextPage ? items[items.length - 1].id : null,
                    totalWeightKg: Number(totals.weight),
                    totalRevenue: Number(totals.revenue),
                    unpricedHarvests: Number(totals.unpriced_harvests ?? 0),
                    speciesThresholdsEnabled: HARVEST_POLICY.speciesThresholdsEnabled,
                    deferredPriceEnabled: HARVEST_POLICY.deferredPriceEnabled,
                    availableQuantityCount:
                        totals.available == null ? null : String(totals.available),
                    finalReasonRequired: Boolean(finalReasonRequired),
                    populationCorrectionEnabled,
                    withdrawal: {
                        ...withdrawalState,
                        ...(withdrawalState.latestEndAt != null
                            ? { latestEndAt: withdrawalState.latestEndAt.toISOString() }
                            : {}),
                    },
                },
            };
        },
        { isolationLevel: 'RepeatableRead' },
    );

/**
 * Resolve ownership before looking up an immutable event within the same season.
 */
const detail = async (ownerId, seasonId, harvestId) => {
    const season = await scope(prisma, ownerId, seasonId);
    const [row] = await readRows(
        prisma,
        Prisma.sql`h.season_id = ${seasonId}::uuid AND h.id = ${harvestId}::uuid`,
    );
    if (!row) throw ApiError.notFound(M.NOT_FOUND);
    return normalize(row, season);
};

// Treat omitted, blank, and whitespace-only optional text as the same persisted value.
const nullableText = (value) => value?.trim() || null;
const estimateCount = (weight, size) =>
    weight.mul(size).toFixed(0, Prisma.Decimal.ROUND_HALF_UP);

// Canonicalize request and stored values so retries compare content rather than representation.
const comparable = (body) => ({
    harvestType: body.harvestType,
    harvestedAt: new Date(body.harvestedAt).toISOString(),
    totalWeightKg: Number(body.totalWeightKg),
    quantityCount: body.quantityCount == null ? null : String(body.quantityCount),
    avgSizePerKg: body.avgSizePerKg == null ? null : Number(body.avgSizePerKg),
    pricePerKg: body.pricePerKg == null ? null : Number(body.pricePerKg),
    estimatedRemainingCount:
        body.harvestType === 'FINAL' ? '0'
            : body.estimatedRemainingCount == null ? null : String(body.estimatedRemainingCount),
    buyerName: nullableText(body.buyerName),
    buyerContact: nullableText(body.buyerContact),
    note: nullableText(body.note),
    varianceReason: nullableText(body.varianceReason),
});

/**
 * Record a validated request once, or replay its saved event when the retry key matches.
 * All write-path queries use the same transaction client so failures abort the entire write.
 */
const create = async (ownerId, seasonId, body, key) => {
    try {
        const result = await prisma.$transaction(
            async (tx) => {
                const season = await scope(tx, ownerId, seasonId, true);
                const input = comparable(body);
                const hasSizeInput = body.avgSizePerKg !== undefined;
                const weight = new Prisma.Decimal(input.totalWeightKg);
                const enteredSize = input.avgSizePerKg == null ? null : new Prisma.Decimal(input.avgSizePerKg);
                const [existing] = await readRows(tx, Prisma.sql`h.idempotency_key = ${key}::uuid`);
                // Replays precede the ACTIVE check so a lost final response remains recoverable.
                if (existing) {
                    // A retry key is reusable only by the same owner, season, and payload.
                    if (existing.season_id !== seasonId || existing.recorded_by !== ownerId)
                        throw ApiError.conflict(M.KEY_CONFLICT);
                    const saved = normalize(existing, season);
                    if (hasSizeInput && !enteredSize) throw ApiError.conflict(M.KEY_CONFLICT);
                    const savedInput = comparable({
                        ...saved,
                        avgSizePerKg: hasSizeInput ? saved.avgSizePerKg : null,
                    });
                    // An omitted derived field is not part of the client's retry fingerprint.
                    const replayInput = {
                        ...input,
                        quantityCount: enteredSize ? estimateCount(weight, enteredSize) : input.quantityCount,
                        estimatedRemainingCount:
                            input.estimatedRemainingCount ?? savedInput.estimatedRemainingCount,
                        // A later confirmation can fill a price omitted from the original request.
                        pricePerKg: input.pricePerKg ?? savedInput.pricePerKg,
                        // Older partials may carry a manual population correction.
                        varianceReason: input.harvestType === 'PARTIAL' && savedInput.varianceReason === null
                            ? null : input.varianceReason,
                    };
                    if (JSON.stringify(savedInput) !== JSON.stringify(replayInput))
                        throw ApiError.conflict(M.KEY_CONFLICT);
                    return {
                        event: {
                            ...saved,
                            warnings: [
                                harvestSizeWarning(saved.avgSizePerKg, season),
                                harvestPriceWarning(saved.pricePerKg == null ? null : new Prisma.Decimal(saved.pricePerKg), season),
                                await biomassDeviationWarning(tx, seasonId, savedInput, true),
                                earlyHarvestWarning(season, existing.harvested_at),
                                !HARVEST_POLICY.withdrawalEnabled
                                    ? M.WITHDRAWAL_UNVERIFIED_WARNING
                                    : null,
                            ].filter(Boolean),
                        },
                        replayed: true,
                        notificationAccountIds: [],
                    };
                }
                if (season.status !== 'ACTIVE') throw ApiError.conflict(M.INACTIVE);
                if (input.pricePerKg == null && !HARVEST_POLICY.deferredPriceEnabled) {
                    throw ApiError.badRequest(M.PRICE_REQUIRED);
                }
                const harvestedAt = new Date(input.harvestedAt);
                // Check cumulative removals and estimates within the locked transaction.
                // Compare MAX time in PostgreSQL to preserve TIMESTAMPTZ microseconds.
                const [history] = await tx.$queryRaw(Prisma.sql`SELECT
                ${populationAvailable(season, harvestedAt)} AS remaining,
                coalesce(${harvestedAt}::timestamptz <= max(harvested_at), false) AS not_after_latest,
                ${input.harvestType === 'FINAL'} AND EXISTS (
                    SELECT 1 FROM operation_executions e
                    JOIN operation_schedules s ON s.id = e.schedule_id
                    WHERE s.season_id = ${seasonId}::uuid AND e.executed_at > ${harvestedAt}::timestamptz
                ) AS has_later_use
                FROM harvest_events WHERE season_id = ${seasonId}::uuid`);
                // Stocking and completion use calendar dates in Vietnam (UTC+7).
                const vietnamDay = new Date(harvestedAt.getTime() + 7 * 3600000)
                    .toISOString()
                    .slice(0, 10);
                // Immutable history makes this rejection permanent, including delayed original requests.
                // A saved key was replayed above, so clients can safely release an uncertain pending key.
                if (history.not_after_latest) {
                    throw validationError(M.INVALID_TIME, HARVEST_ERROR_CODE.TIME_NOT_AFTER_LATEST);
                }
                if (
                    harvestedAt > new Date() ||
                    (season.stockingDate &&
                        vietnamDay < season.stockingDate.toISOString().slice(0, 10))
                ) {
                    throw ApiError.badRequest(M.INVALID_TIME);
                }
                if (history.has_later_use) {
                    throw validationError(M.FINAL_BEFORE_MATERIAL_USE, HARVEST_ERROR_CODE.FINAL_BEFORE_MATERIAL_USE);
                }
                // Preserve legacy replay without allowing new writes beyond VARCHAR(500).
                if (input.note?.length > HARVEST_LIMITS.noteMaxLength) {
                    throw ApiError.badRequest(M.NOTE_TOO_LONG(HARVEST_LIMITS.noteMaxLength));
                }
                const withdrawalWarning = await withdrawal.checkHarvest(tx, seasonId, harvestedAt);
                if (!HARVEST_POLICY.populationCorrectionEnabled && await hasDiseaseBlocker(tx, seasonId)) {
                    if (input.harvestType === 'PARTIAL') {
                        throw validationError(M.DISEASE_ACTIVE, HARVEST_ERROR_CODE.DISEASE_ACTIVE);
                    }
                    if (!input.varianceReason) {
                        throw validationError(M.FINAL_REASON_REQUIRED, HARVEST_ERROR_CODE.FINAL_REASON_REQUIRED);
                    }
                }
                const available = history.remaining;
                if (hasSizeInput) {
                    if (!enteredSize) {
                        throw validationError(M.SIZE_REQUIRED, HARVEST_ERROR_CODE.SIZE_REQUIRED);
                    }
                    input.quantityCount = estimateCount(weight, enteredSize);
                    if (input.quantityCount === '0' || enteredSize.lt(HARVEST_LIMITS.sizeMinPerKg)
                        || enteredSize.gt(HARVEST_LIMITS.sizeMaxPerKg)) {
                        throw validationError(M.INVALID_QUANTITY, HARVEST_ERROR_CODE.INVALID_QUANTITY);
                    }
                }
                if (enteredSize) validateSpeciesSize(enteredSize, season);
                const quantity = input.quantityCount == null ? 0n : BigInt(input.quantityCount);
                let remaining = 0n;
                if (input.harvestType === 'FINAL') {
                    if (input.quantityCount == null || quantity <= 0n) {
                        throw validationError(M.FINAL_COUNT_REQUIRED, HARVEST_ERROR_CODE.FINAL_COUNT_REQUIRED);
                    }
                    if (available != null && quantity > BigInt(available)
                        && !input.varianceReason) {
                        throw validationError(M.VARIANCE_REASON_REQUIRED, HARVEST_ERROR_CODE.VARIANCE_REASON_REQUIRED);
                    }
                }
                if (input.harvestType === 'PARTIAL') {
                    // Run after idempotent replay so legacy saved requests still reconcile.
                    if (input.quantityCount == null || quantity <= 0n) {
                        throw validationError(
                            messages.HARVEST.PARTIAL_COUNT_REQUIRED,
                            HARVEST_ERROR_CODE.PARTIAL_COUNT_REQUIRED,
                        );
                    }
                    if (available == null) {
                        throw validationError(M.POPULATION_UNKNOWN, HARVEST_ERROR_CODE.POPULATION_UNKNOWN);
                    }
                    remaining = BigInt(available) - quantity;
                    if (remaining <= 0n) {
                        throw validationError(M.PARTIAL_EXHAUSTED, HARVEST_ERROR_CODE.POPULATION_MISMATCH);
                    }
                    const [subsequentLoss] = await tx.$queryRaw`SELECT coalesce(sum(mortality_count), 0) AS count
                        FROM shrimp_health_logs WHERE season_id = ${seasonId}::uuid
                            AND is_voided = false AND recorded_at > ${harvestedAt}`;
                    if (new Prisma.Decimal(subsequentLoss.count).gt(remaining.toString())) {
                        throw validationError(M.PARTIAL_LATER_MORTALITY, HARVEST_ERROR_CODE.POPULATION_MISMATCH);
                    }
                    if (input.estimatedRemainingCount != null
                        && BigInt(input.estimatedRemainingCount) !== remaining) {
                        throw validationError(
                            M.PARTIAL_MISMATCH(String(available), quantity.toString(), remaining.toString()),
                            HARVEST_ERROR_CODE.POPULATION_MISMATCH,
                        );
                    }
                    input.estimatedRemainingCount = remaining.toString();
                    // Only legacy partials can carry a manual remainder adjustment.
                    input.varianceReason = null;
                }
                const biomassWarning = await biomassDeviationWarning(tx, seasonId, input);
                // Decimal arithmetic avoids binary floating-point drift in revenue and size calculations.
                const price =
                    input.pricePerKg == null ? null : new Prisma.Decimal(input.pricePerKg);
                if (price?.isZero() && !HARVEST_POLICY.deferredPriceEnabled && !HARVEST_POLICY.speciesThresholdsEnabled) {
                    throw ApiError.badRequest(M.INVALID_QUANTITY);
                }
                validatePrice(price);
                const revenue = price == null ? null : weight.mul(price).toDecimalPlaces(2);
                const size = enteredSize ??
                    new Prisma.Decimal(quantity.toString()).div(weight).toDecimalPlaces(2);
                if (!enteredSize) validateSpeciesSize(size, season);
                // Preserve monetary storage limits while rejecting implausible harvest sizes.
                if (
                    revenue?.gte('10000000000000000') ||
                    size?.lt(HARVEST_LIMITS.sizeMinPerKg) ||
                    size?.gt(HARVEST_LIMITS.sizeMaxPerKg)
                )
                    throw ApiError.badRequest(M.INVALID_QUANTITY);
                const [row] = await tx.$queryRaw(Prisma.sql`INSERT INTO harvest_events
                (season_id, harvest_type, harvested_at, quantity_count, total_weight_kg,
                 avg_size_per_kg, price_per_kg, total_revenue, estimated_remaining_count,
                 buyer_name, buyer_contact, note, variance_reason, recorded_by, idempotency_key)
                VALUES (${seasonId}::uuid, ${input.harvestType.toLowerCase()}::harvest_type,
                    ${harvestedAt}, ${input.quantityCount}::bigint, ${weight}::numeric,
                    ${size}::numeric, ${price}::numeric, ${revenue}::numeric, ${remaining.toString()}::bigint,
                    ${input.buyerName}, ${input.buyerContact}, ${input.note}, ${input.varianceReason}, ${ownerId}::uuid, ${key}::uuid)
                RETURNING *, (SELECT full_name FROM accounts WHERE id = ${ownerId}::uuid) AS recorder_name`);
                await recalculateHealthPopulations(tx, season);
                if (input.harvestType === 'FINAL') {
                    // The event and season completion must commit together or both roll back.
                    const changed = await tx.aquacultureSeason.updateMany({
                        where: { id: seasonId, status: 'ACTIVE' },
                        data: {
                            status: 'COMPLETED',
                            actualEndDate: new Date(`${vietnamDay}T00:00:00Z`),
                        },
                    });
                    if (changed.count !== 1) throw ApiError.conflict(M.CONFLICT);
                    await lifecycle.closeSeason(tx, seasonId, ownerId, false, new Date());
                    // Preserve executed history; cancel only pending work in this same commit.
                    await tx.$executeRaw`UPDATE operation_schedules SET status = 'cancelled',
                    cancellation_type = 'season_completed', cancellation_reason = ${M.SCHEDULE_COMPLETED_REASON},
                    cancelled_by = ${ownerId}::uuid, cancelled_at = ${new Date()}, updated_at = NOW()
                    WHERE season_id = ${seasonId}::uuid AND status = 'planned'`;
                    season.status = 'COMPLETED';
                }
                const isFinal = input.harvestType === 'FINAL';
                const warning = earlyHarvestWarning(season, harvestedAt);
                const assignments = isFinal
                    ? await tx.seasonPersonnelAssignment.findMany({
                          where: {
                              seasonId,
                              unassignedAt: null,
                              role: { in: [PERSONNEL_ROLE.TECHNICIAN, PERSONNEL_ROLE.EXPERT] },
                              account: { status: ACCOUNT_STATUS.ACTIVE },
                          },
                          select: { accountId: true },
                      })
                    : [];
                const notificationAccountIds = [
                    ...new Set([ownerId, ...assignments.map(({ accountId }) => accountId)]),
                ];
                // Notification failure rolls back the financial fact and final completion too.
                await tx.notification.createMany({
                    data: notificationAccountIds.map((accountId) => ({
                        accountId,
                        title: isFinal
                            ? messages.HARVEST.COMPLETED_TITLE
                            : messages.HARVEST.RECORDED_TITLE,
                        content: [
                            messages.HARVEST.RECORDED_CONTENT(
                                season.name,
                                input.totalWeightKg,
                                isFinal,
                            ),
                            accountId === ownerId ? warning : null,
                        ]
                            .filter(Boolean)
                            .join(' '),
                        type: isFinal
                            ? NOTIFICATION_TYPE.SEASON_COMPLETED
                            : NOTIFICATION_TYPE.HARVEST_RECORDED,
                        referenceType: 'aquaculture_season',
                        referenceId: seasonId,
                    })),
                });
                return {
                    event: {
                        ...normalize(row, season),
                        warnings: [
                            warning,
                            withdrawalWarning,
                            biomassWarning,
                            harvestSizeWarning(size, season),
                            harvestPriceWarning(price, season),
                        ].filter(Boolean),
                    },
                    replayed: false,
                    notificationAccountIds,
                };
            },
            { isolationLevel: 'Serializable', timeout: config.productionProtocol.requestTransactionTimeoutMs },
        );
        result.notificationAccountIds.forEach((accountId) => {
            emitNotification(accountId, 'notification:new', { referenceId: seasonId });
        });
        if (!result.replayed) require('../jobs').requestSeason(seasonId);
        return { event: result.event, replayed: result.replayed };
    } catch (error) {
        // Surface uniqueness, serialization, and deadlock conflicts without retrying the write here.
        if (
            ['P2002', 'P2034'].includes(error.code) ||
            (error.code === 'P2010' && ['23505', '40001', '40P01'].includes(error.meta?.code))
        ) {
            throw ApiError.conflict(M.CONFLICT);
        }
        throw error;
    }
};
/**
 * Professional projection for an already authorized season, in the caller's snapshot.
 * No Prisma harvest delegate exists; bind values and select no financial/customer fields.
 * Reverse the legacy latest-estimate ordering so the conservative tied estimate is last.
 */
const readProfessionalHistory = (tx, seasonId, at) =>
    tx.$queryRaw(Prisma.sql`
    SELECT id, harvest_type, harvested_at, quantity_count, total_weight_kg, estimated_remaining_count
    FROM harvest_events WHERE season_id = ${seasonId}::uuid AND harvested_at <= ${at}
    ORDER BY harvested_at ASC, estimated_remaining_count DESC NULLS FIRST, id ASC`);

/**
 * Find the most recent harvest event at or before the calculation time.
 */
const latestHarvestAt = async (tx, seasonId, at) => {
    const [row] = await tx.$queryRaw`SELECT max(harvested_at) AS at FROM harvest_events
        WHERE season_id = ${seasonId}::uuid AND harvested_at <= ${at}`;
    return row?.at ?? null;
};

/** Fill the original missing price once without changing harvest dates or season state. */
const confirmPrice = (ownerId, seasonId, harvestId, pricePerKg) => {
    if (!HARVEST_POLICY.priceConfirmationEnabled) {
        throw ApiError.conflict(M.PRICE_CONFIRMATION_UNAVAILABLE);
    }
    return prisma.$transaction(async (tx) => {
        const season = await scope(tx, ownerId, seasonId, true);
        const [row] = await readRows(tx, Prisma.sql`h.id = ${harvestId}::uuid AND h.season_id = ${seasonId}::uuid`);
        if (!row) throw ApiError.notFound(M.NOT_FOUND);
        const price = new Prisma.Decimal(pricePerKg);
        if (row.price_per_kg != null) {
            // Retrying the same price is safe because it leaves the saved harvest untouched.
            if (price.eq(row.price_per_kg)) return normalize(row, season);
            throw ApiError.conflict(M.PRICE_ALREADY_CONFIRMED);
        }
        validatePrice(price);
        const revenue = price.mul(row.total_weight_kg).toDecimalPlaces(2);
        if (revenue.gte('10000000000000000')) throw ApiError.badRequest(M.INVALID_QUANTITY);
        const [updated] = await tx.$queryRaw`UPDATE harvest_events
            SET price_per_kg = ${price}::numeric, total_revenue = ${revenue}::numeric
            WHERE id = ${harvestId}::uuid AND season_id = ${seasonId}::uuid AND price_per_kg IS NULL
            RETURNING *`;
        if (!updated) throw ApiError.conflict(M.PRICE_ALREADY_CONFIRMED);
        return {
            ...normalize({ ...updated, recorder_name: row.recorder_name }, season),
            warnings: [harvestPriceWarning(price, season)].filter(Boolean),
        };
    });
};

module.exports = { list, detail, create, confirmPrice, readProfessionalHistory, latestHarvestAt };
