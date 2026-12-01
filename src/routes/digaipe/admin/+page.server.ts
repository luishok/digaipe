import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { can } from '$lib/permissions';
import { auditContextFromEvent } from '$lib/server/audit';
import { getReviewFlowMode, setReviewFlowMode } from '$lib/server/settings';
import { isReviewFlowMode } from '$lib/processing-status';

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) redirect(302, '/login');
	const canManageUsers = can(locals.user, 'users.manage');
	const canViewAudit = can(locals.user, 'audit.view');
	const canManageSettings = can(locals.user, 'settings.manage');
	if (!canManageUsers && !canViewAudit && !canManageSettings) redirect(302, '/digaipe');
	const reviewFlowMode = await getReviewFlowMode();
	return { canManageUsers, canViewAudit, canManageSettings, reviewFlowMode };
};

export const actions: Actions = {
	updateReviewFlow: async (event) => {
		if (!can(event.locals.user, 'settings.manage'))
			return fail(403, { error: 'No tiene permiso para modificar la configuración.' });
		const form = await event.request.formData();
		const mode = String(form.get('reviewFlowMode') ?? '').trim();
		const reason = String(form.get('reason') ?? '').trim();
		if (!isReviewFlowMode(mode))
			return fail(400, { error: 'Seleccione un modo de flujo válido.' });
		if (!reason || reason.length > 500)
			return fail(400, { error: 'Indique el motivo del cambio (máximo 500 caracteres).' });
		const context = auditContextFromEvent(event);
		if (!context) return fail(401, { error: 'Debe iniciar sesión.' });
		await setReviewFlowMode(mode, reason, context);
		return {
			message:
				mode === 'strict'
					? 'Flujo de revisión cambiado a Estricto (requiere Documentos revisados antes de Matricular).'
					: 'Flujo de revisión cambiado a Flexible (permite matricular desde Pendiente o Documentos revisados).'
		};
	}
};
