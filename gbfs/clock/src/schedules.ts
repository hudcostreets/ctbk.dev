/** Every workflow in `.github/workflows/` with a `schedule:` trigger, and its crons (UTC), copied from that file.
 * A test reads the workflow files and holds this table equal to them. */
export const SCHEDULES: Record<string, string[]> = {
	'api-check.yml': ['41 9 * * *'],
	'ci.yml': ['0 12 20 * *'],
	'gbfs-compact.yml': ['15 0 * * *'],
	'health-watchdog.yml': ['23 * * * *'],
	'infra-drift.yml': ['17 13 * * *'],
	'tripdata.yml': ['0 9 * * *'],
};
