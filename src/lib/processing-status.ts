export const PROCESSING_STATUSES = [
	'pendiente',
	'documentos_revisados',
	'matriculado',
	'devuelto'
] as const;
export type ProcessingStatus = (typeof PROCESSING_STATUSES)[number];

export const REVIEW_DECISIONS = ['documentos_revisados', 'matriculado', 'devuelto'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const REVIEW_FLOW_MODES = ['flexible', 'strict'] as const;
export type ReviewFlowMode = (typeof REVIEW_FLOW_MODES)[number];

export const REVIEW_FLOW_LABELS: Record<ReviewFlowMode, string> = {
	flexible: 'Flexible (permite matricular desde Pendiente o Documentos revisados)',
	strict: 'Estricto (requiere Documentos revisados antes de Matricular)'
};

export const PROCESSING_STATUS_LABELS: Record<ProcessingStatus, string> = {
	pendiente: 'Pendiente',
	documentos_revisados: 'Documentos revisados',
	matriculado: 'Matriculado',
	devuelto: 'Devuelto'
};

export function processingStatusLabel(status: string | null | undefined): string {
	if (!status) return '';
	if (status in PROCESSING_STATUS_LABELS) {
		return PROCESSING_STATUS_LABELS[status as ProcessingStatus];
	}
	if (status === 'no_matriculado') return 'No matriculado';
	return status;
}

export function isReviewDecision(value: string): value is ReviewDecision {
	return (REVIEW_DECISIONS as readonly string[]).includes(value);
}

export function isReviewFlowMode(value: string): value is ReviewFlowMode {
	return (REVIEW_FLOW_MODES as readonly string[]).includes(value);
}

/**
 * Pure state-transition validator shared by server review actions and tests.
 * Returns null when allowed, or a user-facing Spanish error message when rejected.
 */
export function validateReviewTransition(params: {
	currentStatus: string;
	targetStatus: ReviewDecision;
	flowMode: ReviewFlowMode;
	isSameDayActive: boolean;
}): string | null {
	const { currentStatus, targetStatus, flowMode, isSameDayActive } = params;

	if (currentStatus === targetStatus) {
		return `La admisión ya se encuentra en estado ${processingStatusLabel(currentStatus)}.`;
	}

	if (currentStatus === 'matriculado') {
		return 'Una admisión matriculada no puede modificarse sin desbloquearla primero.';
	}

	if (currentStatus === 'pendiente') {
		if (targetStatus === 'matriculado' && flowMode === 'strict') {
			return 'El flujo estricto está activo: primero debe marcar "Documentos revisados" antes de matricular.';
		}
		return null;
	}

	if (currentStatus === 'documentos_revisados') {
		if (targetStatus === 'matriculado' || targetStatus === 'devuelto') {
			return null;
		}
	}

	if (currentStatus === 'devuelto') {
		if (targetStatus === 'documentos_revisados' && isSameDayActive) {
			return null;
		}
		if (targetStatus === 'matriculado') {
			if (!isSameDayActive) {
				return 'Solo se pueden revisar pendientes o con documentos revisados. Un Devuelto solo puede avanzar el mismo día mientras el proceso esté activo; los demás cambios requieren desbloqueo.';
			}
			if (flowMode === 'strict') {
				return 'El flujo estricto está activo: un Devuelto debe pasar primero a "Documentos revisados" antes de matricularse.';
			}
			return null;
		}
		return 'Solo se pueden revisar pendientes o con documentos revisados. Un Devuelto solo puede avanzar el mismo día mientras el proceso esté activo; los demás cambios requieren desbloqueo.';
	}

	return 'Transición de estado no permitida.';
}
