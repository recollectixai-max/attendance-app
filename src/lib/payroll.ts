import { toZonedTime } from "date-fns-tz";

// ─── Payroll Cycle Helpers ────────────────────────────────────────────────────

/**
 * Returns the current payroll cycle { start: "YYYY-MM-DD", end: "YYYY-MM-DD" }
 * based on IST today. Cycle runs 21st of prev month → 20th of this month.
 * If today is >= 21, cycle is 21st this month → 20th next month.
 */
export function getPayrollCycle(refDate?: Date): { start: string; end: string; totalDays: number } {
    const now = refDate ? toZonedTime(refDate, "Asia/Kolkata") : toZonedTime(new Date(), "Asia/Kolkata");
    const day = now.getDate();
    let cycleStartYear: number, cycleStartMonth: number; // 0-indexed month

    if (day >= 21) {
        cycleStartYear = now.getFullYear();
        cycleStartMonth = now.getMonth(); // current month
    } else {
        // today is 1-20, cycle started on 21st of previous month
        const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        cycleStartYear = prev.getFullYear();
        cycleStartMonth = prev.getMonth();
    }

    const cycleEndMonth = (cycleStartMonth + 1) % 12;
    const cycleEndYear = cycleStartMonth === 11 ? cycleStartYear + 1 : cycleStartYear;

    const start = `${cycleStartYear}-${String(cycleStartMonth + 1).padStart(2, "0")}-21`;
    const end = `${cycleEndYear}-${String(cycleEndMonth + 1).padStart(2, "0")}-20`;

    // Calculate total calendar days in cycle
    const startD = new Date(cycleStartYear, cycleStartMonth, 21);
    const endD = new Date(cycleEndYear, cycleEndMonth, 20);
    const diffMs = endD.getTime() - startD.getTime();
    const totalDays = Math.round(diffMs / 86400000) + 1;

    return { start, end, totalDays };
}