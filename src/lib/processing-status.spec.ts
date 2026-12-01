import assert from 'node:assert/strict';
import test from 'node:test';
import { processingStatusLabel, validateReviewTransition } from './processing-status.ts';

test('processingStatusLabel formats known statuses cleanly', () => {
	assert.equal(processingStatusLabel('pendiente'), 'Pendiente');
	assert.equal(processingStatusLabel('documentos_revisados'), 'Documentos revisados');
	assert.equal(processingStatusLabel('matriculado'), 'Matriculado');
	assert.equal(processingStatusLabel('devuelto'), 'Devuelto');
	assert.equal(processingStatusLabel('no_matriculado'), 'No matriculado');
	assert.equal(processingStatusLabel(null), '');
});

test('flexible flow allows pendiente -> documentos_revisados, matriculado, or devuelto', () => {
	assert.equal(
		validateReviewTransition({
			currentStatus: 'pendiente',
			targetStatus: 'documentos_revisados',
			flowMode: 'flexible',
			isSameDayActive: false
		}),
		null
	);
	assert.equal(
		validateReviewTransition({
			currentStatus: 'pendiente',
			targetStatus: 'matriculado',
			flowMode: 'flexible',
			isSameDayActive: false
		}),
		null
	);
	assert.equal(
		validateReviewTransition({
			currentStatus: 'pendiente',
			targetStatus: 'devuelto',
			flowMode: 'flexible',
			isSameDayActive: false
		}),
		null
	);
});

test('strict flow blocks pendiente -> matriculado and requires documentos_revisados first', () => {
	assert.match(
		validateReviewTransition({
			currentStatus: 'pendiente',
			targetStatus: 'matriculado',
			flowMode: 'strict',
			isSameDayActive: true
		}) ?? '',
		/Documentos revisados/
	);
	assert.equal(
		validateReviewTransition({
			currentStatus: 'pendiente',
			targetStatus: 'documentos_revisados',
			flowMode: 'strict',
			isSameDayActive: false
		}),
		null
	);
	assert.equal(
		validateReviewTransition({
			currentStatus: 'documentos_revisados',
			targetStatus: 'matriculado',
			flowMode: 'strict',
			isSameDayActive: false
		}),
		null
	);
	assert.equal(
		validateReviewTransition({
			currentStatus: 'documentos_revisados',
			targetStatus: 'devuelto',
			flowMode: 'strict',
			isSameDayActive: false
		}),
		null
	);
});

test('same-day active devuelto respects flexible vs strict mode and rejects inactive days', () => {
	assert.equal(
		validateReviewTransition({
			currentStatus: 'devuelto',
			targetStatus: 'documentos_revisados',
			flowMode: 'strict',
			isSameDayActive: true
		}),
		null
	);
	assert.match(
		validateReviewTransition({
			currentStatus: 'devuelto',
			targetStatus: 'matriculado',
			flowMode: 'strict',
			isSameDayActive: true
		}) ?? '',
		/Documentos revisados/
	);
	assert.equal(
		validateReviewTransition({
			currentStatus: 'devuelto',
			targetStatus: 'matriculado',
			flowMode: 'flexible',
			isSameDayActive: true
		}),
		null
	);
	assert.match(
		validateReviewTransition({
			currentStatus: 'devuelto',
			targetStatus: 'documentos_revisados',
			flowMode: 'flexible',
			isSameDayActive: false
		}) ?? '',
		/desbloqueo/
	);
});

test('matriculado and no-op transitions are always blocked', () => {
	assert.match(
		validateReviewTransition({
			currentStatus: 'matriculado',
			targetStatus: 'documentos_revisados',
			flowMode: 'flexible',
			isSameDayActive: true
		}) ?? '',
		/desbloquearla/
	);
	assert.match(
		validateReviewTransition({
			currentStatus: 'documentos_revisados',
			targetStatus: 'documentos_revisados',
			flowMode: 'flexible',
			isSameDayActive: true
		}) ?? '',
		/ya se encuentra/
	);
});
