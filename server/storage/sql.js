/* Pieces of SQL shared by the reports. */

/** Sales that count: not cancelled as if they never happened. */
const LIVE = "status NOT IN ('voided', 'cancelled')";

/** Condition for a day column between two optional YYYY-MM-DD dates. */
function between(column, from, to) {
    const parts = [];
    const params = [];
    if (column && from) { parts.push(`${column} >= ?`); params.push(from); }
    if (column && to) { parts.push(`${column} <= ?`); params.push(to); }
    return { sql: parts.join(' AND ') || 'true', params };
}

/*
 * Reading a json record is slow and `->>` reads all of it again each time. When a report needs several
 * fields, use json_to_record or json_to_recordset, which read it once.
 */

/** A money value inside a record, in whole cents. */
const centsOf = expression => `round((${expression})::numeric * 100)`;

module.exports = { LIVE, between, centsOf };
