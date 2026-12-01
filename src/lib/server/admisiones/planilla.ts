import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { db } from '$lib/server/db';
import {
	APActiveDates,
	admissionProcessings,
	admissionSelections,
	admissions,
	careers,
	mod_admission,
	ocre_types,
	proceso_admission,
	students
} from '$lib/server/db/schema';
import { caracasDateKey } from './processing';
import { formatDate } from '../../dates';
import { searchCondition } from './search';
import { selectionScope, alternativeCountSql } from './enrollment';

export type PlanillaAdmission = Awaited<ReturnType<typeof getActiveAdmissionForPlanilla>>;

export function getTodayDateKey(date = new Date()) {
	return caracasDateKey(date);
}

function activeDateValue(today: string) {
	return new Date(`${today}T00:00:00`);
}

export function cleanNullableFormValue(value: FormDataEntryValue | null, maxLength: number) {
	const text = String(value ?? '').trim();
	if (!text) return null;
	return text.slice(0, maxLength);
}

export async function searchActiveAdmissionsForPlanilla(search: string, today = getTodayDateKey()) {
	const conditions = [
		eq(proceso_admission.isEnabled, true),
		isNull(proceso_admission.closedAt),
		eq(APActiveDates.activeDate, activeDateValue(today))
	];

	const searchFilter = searchCondition(search, {
		cedula: students.identityKey,
		text: [
			students.apellidos_nombres,
			students.telefono,
			students.correo,
			careers.programa_academico,
			proceso_admission.code
		]
	});
	if (searchFilter) conditions.push(searchFilter);

	return db
		.select({
			id: admissions.id,
			alternativeCount: alternativeCountSql(),
			cedula: students.cedula,
			apellidosNombres: students.apellidos_nombres,
			telefono: students.telefono,
			correo: students.correo,
			genero: students.genero,
			careerName: careers.todo,
			programaAcademico: careers.programa_academico,
			clave: careers.clave,
			opcion: admissions.opcion,
			processCode: proceso_admission.code,
			modalityCode: mod_admission.code,
			modalityName: mod_admission.name,
			activeDate: APActiveDates.activeDate,
			periodoIngreso: admissions.periodoIngreso,
			fechaAsignacion: admissions.fechaAsignacion,
			processingStatus: admissionProcessings.status
		})
		.from(admissions)
		.innerJoin(students, eq(admissions.studentId, students.id))
		.innerJoin(careers, eq(admissions.careerId, careers.id))
		.innerJoin(proceso_admission, eq(admissions.procesoId, proceso_admission.id))
		.innerJoin(APActiveDates, eq(proceso_admission.id, APActiveDates.codeId))
		.innerJoin(mod_admission, eq(admissions.modalityId, mod_admission.id))
		.leftJoin(admissionProcessings, eq(admissions.id, admissionProcessings.admissionId))
		.leftJoin(admissionSelections, selectionScope())
		.where(and(...conditions, or(isNull(admissionSelections.admissionId), eq(admissionSelections.admissionId, admissions.id))))
		.orderBy(desc(admissions.fechaAsignacion), desc(admissions.id))
		.limit(20);
}

export async function getActiveAdmissionForPlanilla(
	admissionId: number,
	today = getTodayDateKey()
) {
	const [admission] = await db
		.select({
			id: admissions.id,
			studentId: students.id,
			cedula: students.cedula,
			apellidosNombres: students.apellidos_nombres,
			telefono: students.telefono,
			correo: students.correo,
			genero: students.genero,
			careerName: careers.todo,
			programaAcademico: careers.programa_academico,
			facultad: careers.facultad,
			clave: careers.clave,
			opcion: admissions.opcion,
			processCode: proceso_admission.code,
			modalityCode: mod_admission.code,
			modalityName: mod_admission.name,
			ocreCode: ocre_types.code,
			ocreName: ocre_types.name,
			activeDate: APActiveDates.activeDate,
			periodoIngreso: admissions.periodoIngreso,
			fechaAsignacion: admissions.fechaAsignacion,
			ano: admissions.ano,
			proceso: admissions.proceso
		})
		.from(admissions)
		.innerJoin(students, eq(admissions.studentId, students.id))
		.innerJoin(careers, eq(admissions.careerId, careers.id))
		.innerJoin(proceso_admission, eq(admissions.procesoId, proceso_admission.id))
		.innerJoin(APActiveDates, eq(proceso_admission.id, APActiveDates.codeId))
		.innerJoin(mod_admission, eq(admissions.modalityId, mod_admission.id))
		.leftJoin(ocre_types, eq(admissions.ocreTypeId, ocre_types.id))
		.leftJoin(admissionSelections, selectionScope())
		.where(
			and(
				eq(admissions.id, admissionId),
				eq(proceso_admission.isEnabled, true),
				isNull(proceso_admission.closedAt),
				or(isNull(admissionSelections.admissionId), eq(admissionSelections.admissionId, admissions.id)),
				eq(APActiveDates.activeDate, activeDateValue(today))
			)
		)
		.limit(1);

	return admission ?? null;
}

function titleCase(value: string) {
	return value
		.toLocaleLowerCase('es-VE')
		.replace(/(^|\s|[-'`])(\p{L})/gu, (_match, separator: string, letter: string) => {
			return `${separator}${letter.toLocaleUpperCase('es-VE')}`;
		});
}

function admissionProcessPrefix(processCode: string) {
	return processCode.replace(/^\.+/, '').trim().split('/')[0] ?? processCode;
}

// Only the fields the planilla uses, so rows from the search list work as well as the detail record.
type PlanillaSource = Pick<
	NonNullable<PlanillaAdmission>,
	| 'id'
	| 'processCode'
	| 'clave'
	| 'opcion'
	| 'cedula'
	| 'activeDate'
	| 'apellidosNombres'
	| 'modalityName'
	| 'careerName'
	| 'programaAcademico'
>;

export function buildLegacyPlanillaFields(admission: PlanillaSource) {
	const processPrefix = admissionProcessPrefix(admission.processCode);
	const clave = admission.clave ?? admission.opcion;
	const planilla = `. ${processPrefix}${clave}${admission.cedula}/${admission.activeDate.getFullYear()}`;

	return {
		fechaMat: formatDate(admission.activeDate),
		propio: titleCase(admission.apellidosNombres),
		planilla,
		admissionReference: `ADM-${admission.id}`,
		mod: admission.modalityName,
		prog: admission.careerName ?? admission.programaAcademico,
		estadisticas: `${admission.cedula} --------- ${admission.apellidosNombres}`,
		clave,
		activo: 'SI',
		condicion: 'Admitido'
	};
}
