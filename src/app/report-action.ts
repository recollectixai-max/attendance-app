"use server";
import { adminDb } from "@/lib/firebase-admin";
import { format } from "date-fns";
import ExcelJS from "exceljs";
import { toZonedTime } from "date-fns-tz";

const TIME_ZONE = "Asia/Kolkata";

export async function generateMonthlyReport(year?: number, month?: number, targetUid?: string) {
    try {
        const wb = new ExcelJS.Workbook();

        // 1. Calculate Date Range (21st Prev Month -> 20th Curr Month)
        const now = new Date();
        const targetYear = year || now.getFullYear();
        const targetMonth = month !== undefined ? month : now.getMonth(); // 0-indexed (0=Jan)

        const startDate = new Date(targetYear, targetMonth - 1, 21);
        const endDate = new Date(targetYear, targetMonth, 20);

        // Fetch Holidays Map
        const holidaysStart = format(startDate, "yyyy-MM-dd");
        const holidaysEnd = format(endDate, "yyyy-MM-dd");

        const holidaysSnap = await adminDb.collection("holidays")
            .where("date", ">=", holidaysStart)
            .where("date", "<=", holidaysEnd)
            .get();

        const holidayMap: Record<string, { name: string, type: string }> = {};
        holidaysSnap.forEach(doc => {
            holidayMap[doc.id] = doc.data() as any;
        });

        // Generate array of date objects involved
        const days: { date: Date, dateStr: string, dayName: string, isSunday: boolean }[] = [];
        let cur = new Date(startDate);
        while (cur <= endDate) {
            days.push({
                date: new Date(cur),
                dateStr: format(cur, "yyyy-MM-dd"), // Matches Firestore ID
                dayName: format(cur, "EEE"),
                isSunday: cur.getDay() === 0
            });
            cur.setDate(cur.getDate() + 1);
        }

        // 2. Fetch Users
        let users: { uid: string, name: string, email: string }[] = [];

        if (targetUid) {
            const userDoc = await adminDb.collection("users").doc(targetUid).get();
            if (userDoc.exists) {
                const d = userDoc.data();
                users.push({ uid: userDoc.id, name: d?.name || "Employee", email: d?.email });
            }
        } else {
            const usersSnap = await adminDb.collection("users").orderBy("name").get();
            users = usersSnap.docs.map(doc => ({ uid: doc.id, name: doc.data().name || "Unknown", email: doc.data().email }));
        }

        for (const user of users) {
            const safeName = (user.name || "Employee").replace(/[*?:/\[\]\\]/g, "");
            const ws = wb.addWorksheet(safeName);

            ws.columns = [
                { header: "Date", key: "date", width: 15 },
                { header: "Day", key: "day", width: 10 },
                { header: "Punch In", key: "in", width: 15 },
                { header: "Punch Out", key: "out", width: 15 },
                { header: "Late (min)", key: "late", width: 10 },
                { header: "Overtime (min)", key: "ot", width: 15 },
                { header: "Status", key: "status", width: 20 },
                { header: "Leave", key: "leave", width: 15 },
            ];

            const refs = days.map(d => adminDb.collection("attendance").doc(`${user.uid}_${d.dateStr}`));
            const snaps = await adminDb.getAll(...refs);
            const leaveSnap = await adminDb.collection("leaveRequests")
                .where("uid", "==", user.uid)
                .where("status", "==", "Approved")
                .where("leaveDate", ">=", holidaysStart)
                .where("leaveDate", "<=", holidaysEnd)
                .get();
            const leaveMap: Record<string, string> = {};
            leaveSnap.forEach(doc => {
                const data = doc.data();
                leaveMap[data.leaveDate] = data.approvedLeaveType;
            });

            days.forEach((day, index) => {
                const doc = snaps[index];
                const leaveType = leaveMap[day.dateStr];
                const rowData: any = {
                    date: day.dateStr,
                    day: day.dayName,
                    in: "-",
                    out: "-",
                    late: 0,
                    ot: 0,
                    status: "",
                    leave: leaveType || "-"
                };

                let isYellow = false; // Holiday/Sunday
                let isRed = false;    // Absent
                let isOrange = false; // Half Day
                let isGreen = false;  // Overtime
                let isBlue = false;   // Paid Leave
                let isPurple = false; // WFH

                // 1. Determine Day Type
                let isHoliday = day.isSunday; // Sunday default
                let holidayName = "Sunday";

                // Saturday Logic (Default: 2nd & 4th = Holiday)
                if (day.dayName === "Sat") {
                    const d = day.date.getDate();
                    const weekNum = Math.ceil(d / 7);
                    if (weekNum === 2 || weekNum === 4) {
                        isHoliday = true;
                        holidayName = "Saturday Holiday";
                    }
                }

                // Custom Holiday Override
                if (holidayMap[day.dateStr]) {
                    const h = holidayMap[day.dateStr];
                    if (h.type === "working") {
                        isHoliday = false; // Force working
                    } else {
                        isHoliday = true;
                        holidayName = h.name || "Holiday";
                    }
                }

                // Default Status
                if (isHoliday) rowData.status = holidayName;
                else rowData.status = "Absent";

                // 2. Check Attendance
                if (doc.exists) {
                    const data = doc.data();
                    if (data) {
                        // Fix Timezone for Display
                        if (data.punchIn) {
                            const inDate = toZonedTime(data.punchIn.time.toDate(), TIME_ZONE);
                            rowData.in = format(inDate, "hh:mm a");
                        }
                        if (data.punchOut) {
                            const outDate = toZonedTime(data.punchOut.time.toDate(), TIME_ZONE);
                            rowData.out = format(outDate, "hh:mm a");
                        }

                        rowData.late = data.lateMinutes || 0;
                        rowData.ot = data.overtimeMinutes || 0;
                        rowData.status = data.status || "Present";

                        // Status Colors
                        if (rowData.status === "Half Day") isOrange = true;

                        // Overtime Logic for Saturdays/Holidays
                        if (isHoliday) {
                            isGreen = true;
                            // If working on a Holiday, indicate it
                            rowData.status = `${holidayName} (Worked)`;
                        } else if (rowData.ot > 0) {
                            isGreen = true;
                        }

                        if (rowData.status === "Absent") isRed = true;
                    }
                } else {
                    // No Record
                    if (isHoliday) {
                        isYellow = true;
                    } else if (leaveType === "Paid Leave") {
                        rowData.status = leaveType;
                        isBlue = true;
                    } else if (leaveType === "WFH") {
                        rowData.status = leaveType;
                        isPurple = true;
                    } else {
                        isRed = true; // Absent on Working Day
                    }
                }

                const row = ws.addRow(rowData);

                // Apply Styles
                let bgColor = '';
                let fontColor = '';

                if (isGreen) {
                    bgColor = 'FFC6EFCE'; // Light Green
                    fontColor = '006100'; // Dark Green
                } else if (isOrange) {
                    bgColor = 'FFFFEB9C'; // Light Orange
                    fontColor = '9C5700'; // Dark Orange
                } else if (isRed) {
                    bgColor = 'FFFFC7CE'; // Light Red
                    fontColor = '9C0006'; // Dark Red
                } else if (isYellow) {
                    bgColor = 'FFFFFF00'; // Bright Yellow
                } else if (isBlue) {
                    bgColor = 'FFDDEBF7'; // Light Blue
                    fontColor = 'FF1F4E78'; // Dark Blue
                } else if (isPurple) {
                    bgColor = 'FFE4DFEC'; // Light Purple
                    fontColor = 'FF7030A0'; // Dark Purple
                }

                if (bgColor) {
                    row.eachCell((cell: any) => {
                        cell.fill = {
                            type: 'pattern',
                            pattern: 'solid',
                            fgColor: { argb: bgColor }
                        };
                        if (fontColor) {
                            cell.font = { color: { argb: fontColor } };
                        }
                    });
                }
            });
        }

        const buffer = await wb.xlsx.writeBuffer();

        // Dynamic Filename
        let filename = `Attendance_Report_${format(startDate, "MMM_dd")}_to_${format(endDate, "MMM_dd")}.xlsx`;
        if (targetUid && users.length > 0) {
            filename = `${users[0].name.replace(/\s+/g, '_')}_Attendance_${format(startDate, "MMM")}.xlsx`;
        }

        return {
            success: true,
            data: Buffer.from(buffer).toString('base64'),
            filename: filename
        };

    } catch (e: any) {
        console.error("Export Error:", e);
        return { success: false, error: e.message };
    }
}

// ─── Salary Report ────────────────────────────────────────────────────────────

export interface EmployeeSalaryRow {
    uid: string;
    name: string;
    monthlySalary: number;
    payrollPeriod: string;
    presentDays: number;
    sundays: number;
    holidays: number;
    paidLeave: number;
    wfh: number;
    halfDays: number;
    lwp: number;
    totalDays: number;
    dailySalary: number;
    deduction: number;
    finalSalary: number;
}

/**
 * Calculates the salary report for a payroll cycle (21st→20th).
 * month is 0-indexed end month. e.g. month=7 (Aug) => 21 Jul → 20 Aug.
 */
export async function getSalaryReport(
    year?: number,
    month?: number,
    targetUid?: string
): Promise<{ success: boolean; data?: EmployeeSalaryRow[]; cycleLabel?: string; error?: string }> {
    try {
        const now = new Date();
        const targetYear = year ?? now.getFullYear();
        const targetMonth = month !== undefined ? month : now.getMonth(); // 0-indexed

        // Cycle: 21 of (targetMonth-1) → 20 of targetMonth
        const startDate = new Date(targetYear, targetMonth - 1, 21);
        const endDate = new Date(targetYear, targetMonth, 20);
        const startStr = format(startDate, "yyyy-MM-dd");
        const endStr = format(endDate, "yyyy-MM-dd");

        // Total calendar days in cycle
        const diffMs = endDate.getTime() - startDate.getTime();
        const totalDays = Math.round(diffMs / 86400000) + 1;

        const cycleLabel = `${format(startDate, "dd MMM yyyy")} – ${format(endDate, "dd MMM yyyy")}`;

        // Build array of all dates in cycle
        type DayEntry = { dateStr: string; isSunday: boolean; dayName: string; dateObj: Date };
        const days: DayEntry[] = [];
        let cur = new Date(startDate);
        while (cur <= endDate) {
            days.push({
                dateStr: format(cur, "yyyy-MM-dd"),
                isSunday: cur.getDay() === 0,
                dayName: format(cur, "EEE"),
                dateObj: new Date(cur),
            });
            cur.setDate(cur.getDate() + 1);
        }

        // Fetch holidays
        const holidaysSnap = await adminDb.collection("holidays")
            .where("date", ">=", startStr)
            .where("date", "<=", endStr)
            .get();
        const holidayMap: Record<string, { name: string; type: string }> = {};
        holidaysSnap.forEach(doc => { holidayMap[doc.id] = doc.data() as any; });

        // Build effective paid-holiday set (Sundays + custom holidays, excluding force-working days)
        const paidHolidayDates = new Set<string>();
        days.forEach(day => {
            let isHol = day.isSunday;
            if (day.dayName === "Sat") {
                const weekNum = Math.ceil(day.dateObj.getDate() / 7);
                if (weekNum === 2 || weekNum === 4) isHol = true;
            }
            if (holidayMap[day.dateStr]) {
                isHol = holidayMap[day.dateStr].type !== "working";
            }
            if (isHol) paidHolidayDates.add(day.dateStr);
        });

        // Fetch users
        let users: { uid: string; name: string; monthlySalary: number }[] = [];
        if (targetUid) {
            const doc = await adminDb.collection("users").doc(targetUid).get();
            if (doc.exists) {
                const d = doc.data()!;
                users.push({ uid: doc.id, name: d.name || "Employee", monthlySalary: d.monthlySalary || 0 });
            }
        } else {
            const snap = await adminDb.collection("users").orderBy("name").get();
            users = snap.docs.map(doc => ({
                uid: doc.id,
                name: doc.data().name || "Unknown",
                monthlySalary: doc.data().monthlySalary || 0,
            }));
        }

        const result: EmployeeSalaryRow[] = [];

        for (const user of users) {
            // Fetch attendance for this user in the cycle
            const attRefs = days.map(d => adminDb.collection("attendance").doc(`${user.uid}_${d.dateStr}`));
            const attSnaps = await adminDb.getAll(...attRefs);
            const attMap: Record<string, any> = {};
            attSnaps.forEach((snap, i) => {
                if (snap.exists) attMap[days[i].dateStr] = snap.data();
            });

            // Fetch approved leave requests for this user in the cycle
            const leaveSnap = await adminDb.collection("leaveRequests")
                .where("uid", "==", user.uid)
                .where("status", "==", "Approved")
                .where("leaveDate", ">=", startStr)
                .where("leaveDate", "<=", endStr)
                .get();

            const leaveMap: Record<string, string> = {}; // date → approvedLeaveType
            leaveSnap.forEach(doc => {
                const d = doc.data();
                leaveMap[d.leaveDate] = d.approvedLeaveType;
            });

            let presentDays = 0;
            let sundayCount = 0;
            let holidayCount = 0;
            let paidLeaveCount = 0;
            let wfhCount = 0;
            let halfDayCount = 0;
            let lwpCount = 0;

            days.forEach(day => {
                const isHoliday = paidHolidayDates.has(day.dateStr);
                const isSundayDay = day.isSunday;
                const att = attMap[day.dateStr];
                const leaveType = leaveMap[day.dateStr];

                // Sundays (not overridden by a custom holiday entry)
                if (isSundayDay && !holidayMap[day.dateStr]) {
                    sundayCount++;
                    return;
                }
                // Holidays (not force-working)
                if (isHoliday && !isSundayDay) {
                    holidayCount++;
                    // If they punched in on a holiday, also count as present
                    if (att && att.status === "Present") presentDays++;
                    return;
                }

                // Working day — check approved leave first
                if (leaveType) {
                    if (leaveType === "Paid Leave") paidLeaveCount++;
                    else if (leaveType === "WFH") wfhCount++;
                    else if (leaveType === "LWP") lwpCount++;
                    return;
                }

                // No leave — check attendance
                if (att) {
                    if (att.status === "Present" || att.status === "Working") presentDays++;
                    else if (att.status === "Half Day") halfDayCount++;
                    else lwpCount++; // Absent or any other status
                } else {
                    // No attendance, no approved leave → LWP
                    lwpCount++;
                }
            });

            const dailySalary = totalDays > 0 ? user.monthlySalary / totalDays : 0;
            const deduction = lwpCount * dailySalary + halfDayCount * 0.5 * dailySalary;
            const finalSalary = Math.max(0, user.monthlySalary - deduction);

            result.push({
                uid: user.uid,
                name: user.name,
                monthlySalary: user.monthlySalary,
                payrollPeriod: cycleLabel,
                presentDays,
                sundays: sundayCount,
                holidays: holidayCount,
                paidLeave: paidLeaveCount,
                wfh: wfhCount,
                halfDays: halfDayCount,
                lwp: lwpCount,
                totalDays,
                dailySalary: Math.round(dailySalary * 100) / 100,
                deduction: Math.round(deduction * 100) / 100,
                finalSalary: Math.round(finalSalary * 100) / 100,
            });
        }

        return { success: true, data: result, cycleLabel };
    } catch (e: any) {
        console.error("Salary Report Error:", e);
        return { success: false, error: e.message };
    }
}
