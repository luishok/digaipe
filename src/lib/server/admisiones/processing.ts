import { and, eq, isNull } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	admissionProcessings,
	admissionSelections,
	APActiveDates,
	proceso_admission,
	user
} from '$lib/server/db/schema';
import type { AuditContext } from '$lib/server/audit';
import { auditedTransaction, writeAuditLog } from '$lib/server/audit';
import { assertAdmissionUsable } from './enrollment';
import { dateValue } from '../../dates';
import { PROCESSING_STATUSES, type ProcessingStatus } from '$lib/processing-status';
export { caracasDateKey, dateValue } from '../../dates';
export { PROCESSING_STATUSES as processingStatuses, type ProcessingStatus };

export async function processIsActiveOnDate(processId: number, dateKey: string) {
	const [row] = await db
		.select({ id: proceso_admission.id })
		.from(proceso_admission)
		.innerJoin(APActiveDates, eq(proceso_admission.id, APActiveDates.codeId))
		.where(
			and(
				eq(proceso_admission.id, processId),
				eq(proceso_admission.isEnabled, true),
				isNull(proceso_admission.closedAt),
				eq(APActiveDates.activeDate, dateValue(dateKey))
			)
		)
		.limit(1);
	return Boolean(row);
}

export async function getAdmissionProcessing(admissionId: number) {
	const [row] = await db
		.select({
			status: admissionProcessings.status,
			processingDate: admissionProcessings.processingDate,
			planillaGeneratedAt: admissionProcessings.planillaGeneratedAt,
			reviewedAt: admissionProcessings.reviewedAt,
			reviewedBy: user.name,
			returnReason: admissionProcessings.returnReason,
			unlockedAt: admissionProcessings.unlockedAt,
			unlockReason: admissionProcessings.unlockReason
		})
		.from(admissionProcessings)
		.leftJoin(user, eq(admissionProcessings.reviewedByUserId, user.id))
		.where(eq(admissionProcessings.admissionId, admissionId))
		.limit(1);
	return row ?? null;
}

export async function ensureAdmissionProcessing(
	admissionId: number,
	generatedByUserId: string,
	processingDate: string,
	auditContext: AuditContext
) {
	return auditedTransaction(auditContext, async (tx) => {
		const usable = await assertAdmissionUsable(tx, admissionId, processingDate);
		const now = new Date();
		const lockModality = usable.selectedId === null;
		if (lockModality) {
			await tx.insert(admissionSelections).values({
				studentId: usable.studentId,
				careerId: usable.careerId,
				procesoId: usable.procesoId,
				admissionId,
				selectedAt: now,
				selectedByUserId: generatedByUserId
			});
		}

		const [existing] = await tx
			.select()
			.from(admissionProcessings)
			.where(eq(admissionProcessings.admissionId, admissionId))
			.limit(1);
		if (existing) {
			if (lockModality) {
				await writeAuditLog(tx, auditContext, {
					action: 'admission_modality.locked',
					entityType: 'admission_processing',
					entityId: existing.id,
					after: { admissionId, selectedAdmissionId: admissionId }
				});
			}
			return { processing: existing, created: false };
		}

		const [insert] = await tx.insert(admissionProcessings).values({
			admissionId,
			processingDate: dateValue(processingDate),
			generatedByUserId,
			status: 'pendiente'
		});
		await writeAuditLog(tx, auditContext, {
			action: 'admission_planilla.generated',
			entityType: 'admission_processing',
			entityId: insert.insertId,
			after: { admissionId, processingDate, status: 'pendiente', modalityLocked: lockModality }
		});
		const [processing] = await tx
			.select()
			.from(admissionProcessings)
			.where(eq(admissionProcessings.id, Number(insert.insertId)))
			.limit(1);
		if (!processing) throw new Error('No se pudo registrar la generación de la planilla.');
		return { processing, created: true };
	});
}
