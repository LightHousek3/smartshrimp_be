/** Shared population accounting for harvests and derived shrimp-health estimates. */
const { Prisma } = require('@prisma/client');

/**
 * Count actual removals as of the observation instead of reusing partial-harvest snapshots.
 * A legacy manual remainder or a harvest with incomplete counts is the last usable baseline.
 */
const populationAvailable = (season, at, through = null) => Prisma.sql`(SELECT
    CASE WHEN removed.finalized THEN 0
         WHEN available.count < 0 THEN 0
         ELSE available.count END
    FROM (SELECT ${season.initialQuantity}::bigint AS initial_count) stocking
    LEFT JOIN LATERAL (
        SELECT h.harvested_at, h.estimated_remaining_count
        FROM harvest_events h
        WHERE h.season_id = ${season.id}::uuid AND h.harvested_at <= ${at}
          AND h.harvest_type = 'partial'
          AND (stocking.initial_count IS NULL OR h.quantity_count IS NULL OR nullif(btrim(h.variance_reason), '') IS NOT NULL)
        ORDER BY h.harvested_at DESC, h.estimated_remaining_count ASC NULLS LAST, h.id DESC
        LIMIT 1
    ) baseline ON true
    CROSS JOIN LATERAL (
        SELECT coalesce(sum(h.quantity_count) FILTER (WHERE h.harvest_type = 'partial'), 0) AS harvested,
               coalesce(bool_or(h.harvest_type = 'final'), false) AS finalized
        FROM harvest_events h
        WHERE h.season_id = ${season.id}::uuid AND h.harvested_at <= ${at}
          AND (baseline.harvested_at IS NULL OR h.harvested_at > baseline.harvested_at OR h.harvest_type = 'final')
    ) removed
    CROSS JOIN LATERAL (
        SELECT coalesce(sum(l.mortality_count), 0) AS count
        FROM shrimp_health_logs l
        WHERE l.season_id = ${season.id}::uuid AND NOT l.is_voided AND l.recorded_at <= ${at}
          AND (baseline.harvested_at IS NULL OR l.recorded_at > baseline.harvested_at)
          ${through ? Prisma.sql`AND (l.recorded_at < ${at} OR
              (l.created_at, l.id) <= (${through.createdAt}, ${through.id}))` : Prisma.empty}
    ) mortality
    CROSS JOIN LATERAL (
        SELECT coalesce(baseline.estimated_remaining_count, stocking.initial_count)
             - removed.harvested - mortality.count AS count
    ) available)`;


/** Read the live-population reference at an observation time using the caller's snapshot. */
const availableAt = async (client, season, at) => {
    const [row] = await client.$queryRaw(Prisma.sql`SELECT ${populationAvailable(season, at)} AS available`);
    return row?.available == null ? null : BigInt(row.available);
};

/** Recompute derived health facts without carrying a pre-harvest estimate past a harvest. */
const recalculateHealthPopulations = async (tx, season) => {
    const recordedPopulation = populationAvailable(season, Prisma.sql`health.recorded_at`, {
        createdAt: Prisma.sql`health.created_at`,
        id: Prisma.sql`health.id`,
    });
    // Update all affected estimates in one statement while the caller holds the season lock.
    await tx.$executeRaw(Prisma.sql`
        WITH populations AS MATERIALIZED (
            SELECT health.id, health.sample_size, health.avg_weight_g, health.estimated_biomass_kg,
                ${recordedPopulation} AS available
            FROM shrimp_health_logs health
            WHERE health.season_id = ${season.id}::uuid AND NOT health.is_voided
        ), estimates AS (
            SELECT id, available,
                CASE WHEN sample_size > 0 AND avg_weight_g > 0
                     THEN round(available * avg_weight_g / 1000.0, 3)
                     ELSE estimated_biomass_kg END AS biomass
            FROM populations
            WHERE available IS NOT NULL
        )
        UPDATE shrimp_health_logs health
        SET estimated_population = estimates.available, estimated_biomass_kg = estimates.biomass
        FROM estimates
        WHERE health.id = estimates.id
          AND (health.estimated_population IS DISTINCT FROM estimates.available
               OR health.estimated_biomass_kg IS DISTINCT FROM estimates.biomass)
    `);
};

module.exports = { populationAvailable, availableAt, recalculateHealthPopulations };
