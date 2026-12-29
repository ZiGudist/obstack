/**
 * The most characters of a line that a list reads. Whoever sends a line decides how long it is, and
 * a list holds hundreds of them in memory, on the page and in the answer of a tool. It is more than
 * the longest stack trace that ingest keeps. A line that is opened by itself is read whole.
 */
export const LINE_START = 20_000;

/**
 * For a SELECT. It has a name of its own, because the order of the lines and their ids are made of
 * the whole text, and ClickHouse would put an alias in the place of the column there.
 */
export const LINE_START_SQL = `leftUTF8(body, ${LINE_START + 1}) AS start`;
export const LINE_START_SQL_PG = `left(body, ${LINE_START + 1}) AS start`;

export const lineStart = (start: string): string => (start.length > LINE_START ? `${start.slice(0, LINE_START).toWellFormed()}… [cut]` : start);
