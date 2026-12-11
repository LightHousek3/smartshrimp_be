const { Prisma } = require('@prisma/client');

// A stock-out contributes its stored lot cost only when it matches a pond execution.
const materialUseCostSource = Prisma.sql`
    FROM inventory_transactions t
    JOIN operation_executions e
      ON e.id = t.reference_id AND t.reference_type = 'operation_execution'
     AND t.transaction_type = 'stock_out'
    JOIN operation_schedules os ON os.id = e.schedule_id AND os.season_id = t.season_id
    JOIN aquaculture_seasons s ON s.id = os.season_id
    JOIN ponds p ON p.id = s.pond_id
    JOIN farms f ON f.id = p.farm_id
    JOIN products pr
      ON pr.id = t.product_id AND pr.farm_id = f.id
     AND pr.id = COALESCE(e.actual_product_id, os.product_id)
`;

module.exports = { materialUseCostSource };
