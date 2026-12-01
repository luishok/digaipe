import { eq } from 'drizzle-orm';
import { db } from '$lib/server/db';
import { appSettings } from '$lib/server/db/schema';
import { auditedTransaction, writeAuditLog, type AuditContext } from '$lib/server/audit';
import { isReviewFlowMode, type ReviewFlowMode } from '$lib/processing-status';

export const REVIEW_FLOW_SETTING_KEY = 'review_flow_mode';

type Reader = Pick<typeof db, 'select'>;

export async function getReviewFlowMode(reader: Reader = db): Promise<ReviewFlowMode> {
	const [row] = await reader
		.select({ value: appSettings.value })
		.from(appSettings)
		.where(eq(appSettings.key, REVIEW_FLOW_SETTING_KEY))
		.limit(1);
	if (row && isReviewFlowMode(row.value)) return row.value;
	return 'flexible';
}

export async function setReviewFlowMode(
	mode: ReviewFlowMode,
	reason: string,
	context: AuditContext
): Promise<{ previous: ReviewFlowMode; current: ReviewFlowMode }> {
	return auditedTransaction(context, async (tx) => {
		const [existing] = await tx
			.select({ value: appSettings.value })
			.from(appSettings)
			.where(eq(appSettings.key, REVIEW_FLOW_SETTING_KEY))
			.for('update');
		const previous: ReviewFlowMode =
			existing && isReviewFlowMode(existing.value) ? existing.value : 'flexible';
		const now = new Date();
		if (existing) {
			await tx
				.update(appSettings)
				.set({ value: mode, updatedAt: now, updatedByUserId: context.actorUserId })
				.where(eq(appSettings.key, REVIEW_FLOW_SETTING_KEY));
		} else {
			await tx.insert(appSettings).values({
				key: REVIEW_FLOW_SETTING_KEY,
				value: mode,
				updatedAt: now,
				updatedByUserId: context.actorUserId
			});
		}
		await writeAuditLog(tx, context, {
			action: 'app_setting.updated',
			entityType: 'app_setting',
			entityId: REVIEW_FLOW_SETTING_KEY,
			before: { value: previous },
			after: { value: mode },
			metadata: { reason }
		});
		return { previous, current: mode };
	});
}
