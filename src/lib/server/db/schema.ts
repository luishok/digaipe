import {
	mysqlTable,
	serial,
	int,
	text,
	varchar,
	char,
	boolean,
	date,
	json,
	timestamp,
	index,
	primaryKey,
	foreignKey,
	unique,
	bigint
} from 'drizzle-orm/mysql-core';
import { SQL, sql } from 'drizzle-orm';
import { user } from './auth.schema';

//LISTA DE CARRERAS
export const careers = mysqlTable('careers', {
	id: serial('id').primaryKey(),
	programa_academico: text('programa_academico').notNull(),
	codigo: int('codigo'),
	ofae: varchar('ofae', { length: 4 }).notNull(),
	ocre: int('ocre'),
	facultad: text('facultad').notNull(),
	todo: text('todo').generatedAlwaysAs(
		(): SQL => sql`concat(${careers.programa_academico},"(", ${careers.facultad}, ")")`,
		{ mode: 'virtual' }
	),
	nucleo: char('nucleo').notNull(),

	clave: varchar('clave', { length: 5 })
		.notNull()
		.generatedAlwaysAs((): SQL => sql`concat(${careers.nucleo},${careers.ofae})`, {
			mode: 'virtual'
		})
});

//MODALIDADES DE ADMISION
export const mod_admission = mysqlTable('admission_modalities', {
	id: serial('id').primaryKey(),
	code: varchar('codigo_admission', { length: 4 }).notNull().unique(),
	name: varchar('nombre', { length: 128 }).notNull().unique()
});

//PROCESOS DE ADMISION
export const proceso_admission = mysqlTable('admission_processes', {
	id: serial('id').primaryKey(),
	code: varchar('num_asignacion', { length: 100 }).notNull().unique(),
	isEnabled: boolean('is_enabled').notNull().default(true),
	closedAt: timestamp('closed_at', { fsp: 3 }),
	closedByUserId: varchar('closed_by_user_id', { length: 36 }).references(() => user.id),
	closureReason: varchar('closure_reason', { length: 500 })
});

export const APActiveDates = mysqlTable(
	'ap_active_dates',
	{
		codeId: bigint('code_id', { mode: 'number', unsigned: true }).notNull(),
		activeDate: date('active_date').notNull()
	},
	(table) => ({
		pk: primaryKey({ columns: [table.codeId, table.activeDate] }),

		// Custom constraint name instead of the auto-generated monster
		codeIdFk: foreignKey({
			name: 'ap_active_dates_code_id_fk', // <-- your custom name
			columns: [table.codeId],
			foreignColumns: [proceso_admission.id]
		}).onDelete('cascade')
	})
);

// ── Catalog: OCRE process types (ADM, DIFMAT, …) ──────────────────────────
export const auditLogs = mysqlTable(
	'audit_logs',
	{
		id: serial('id').primaryKey(),
		actorUserId: varchar('actor_user_id', { length: 36 })
			.notNull()
			.references(() => user.id),
		action: varchar('action', { length: 128 }).notNull(),
		entityType: varchar('entity_type', { length: 128 }).notNull(),
		entityId: varchar('entity_id', { length: 128 }).notNull(),
		before: json('before'),
		after: json('after'),
		metadata: json('metadata'),
		ipAddress: text('ip_address'),
		userAgent: text('user_agent'),
		createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull()
	},
	(table) => [
		index('audit_logs_actor_idx').on(table.actorUserId),
		index('audit_logs_entity_idx').on(table.entityType, table.entityId),
		index('audit_logs_action_idx').on(table.action),
		index('audit_logs_created_at_idx').on(table.createdAt)
	]
);

export const auditEvents = mysqlTable(
	'audit_events',
	{
		sequence: bigint('sequence', { mode: 'number', unsigned: true }).primaryKey(),
		eventId: varchar('event_id', { length: 36 }).notNull(),
		occurredAt: timestamp('occurred_at', { fsp: 3 }).notNull(),
		source: varchar('source', { length: 24 }).notNull(),
		action: varchar('action', { length: 128 }).notNull(),
		outcome: varchar('outcome', { length: 24 }).notNull(),
		actorUserId: varchar('actor_user_id', { length: 36 }),
		actorName: varchar('actor_name', { length: 255 }),
		actorEmail: varchar('actor_email', { length: 255 }),
		correlationId: varchar('correlation_id', { length: 36 }),
		ipAddress: text('ip_address'),
		userAgent: text('user_agent'),
		entityType: varchar('entity_type', { length: 128 }).notNull(),
		entityId: varchar('entity_id', { length: 128 }).notNull(),
		beforeValue: json('before_value'),
		afterValue: json('after_value'),
		metadata: json('metadata'),
		previousHash: char('previous_hash', { length: 64 }).notNull(),
		eventHash: char('event_hash', { length: 64 }).notNull()
	},
	(table) => [
		unique('audit_events_event_id_unique').on(table.eventId),
		index('audit_events_occurred_idx').on(table.occurredAt),
		index('audit_events_action_idx').on(table.action, table.outcome),
		index('audit_events_actor_idx').on(table.actorUserId),
		index('audit_events_entity_idx').on(table.entityType, table.entityId),
		index('audit_events_correlation_idx').on(table.correlationId)
	]
);

export const auditChainState = mysqlTable('audit_chain_state', {
	id: int('id').primaryKey(),
	lastSequence: bigint('last_sequence', { mode: 'number', unsigned: true }).notNull(),
	lastHash: char('last_hash', { length: 64 }).notNull(),
	updatedAt: timestamp('updated_at', { fsp: 3 }).notNull()
});

export const ocre_types = mysqlTable('ocre_types', {
	id: serial('id').primaryKey(),
	code: varchar('code', { length: 10 }).notNull().unique(), // 'ADM' | 'DIFMAT'
	name: varchar('name', { length: 128 }).notNull()
});

// ── Students ───────────────────────────────────────────────────────────────
const compactStudentCedula = sql`upper(replace(replace(replace(replace(replace(replace(replace(cedula, ' ', ''), '-', ''), '.', ''), char(9), ''), char(10), ''), char(13), ''), char(194,160 using utf8mb4), ''))`;
const studentCedulaDigits = sql`substring(${compactStudentCedula}, 2)`;
const studentCedulaNonDigits = sql`replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(${studentCedulaDigits},'0',''),'1',''),'2',''),'3',''),'4',''),'5',''),'6',''),'7',''),'8',''),'9','')`;

export const students = mysqlTable('students', {
	id: serial('id').primaryKey(),
	cedula: varchar('cedula', { length: 12 }).notNull().unique(), // 'V013118120'
	// Preserve the original cédula, but enforce identity independently of its formatting.
	identityKey: varchar('identity_key', { length: 10 })
		.generatedAlwaysAs((): SQL => sql`case when ascii(left(${compactStudentCedula}, 1)) in (69,86) and char_length(${studentCedulaDigits}) between 1 and 9 and char_length(${studentCedulaNonDigits}) = 0 and trim(leading '0' from ${studentCedulaDigits}) <> '' then concat(left(${compactStudentCedula}, 1), lpad(${studentCedulaDigits}, 9, '0')) else null end`, { mode: 'stored' })
		.notNull()
		.unique('students_identity_key_unique'),
	apellidos_nombres: varchar('apellidos_nombres', { length: 255 }).notNull(),
	telefono: varchar('telefono', { length: 60 }),
	correo: varchar('correo', { length: 255 }),
	genero: varchar('genero', { length: 20 })
});

// ── Admissions (core record — one row per student+career assignment) ────────
export const admissionImportBatches = mysqlTable(
	'admission_import_batches',
	{
		id: serial('id').primaryKey(),
		uploadedByUserId: varchar('uploaded_by_user_id', { length: 36 })
			.notNull()
			.references(() => user.id),
		status: varchar('status', { length: 16 }).notNull().default('draft'),
		sourceFileName: varchar('source_file_name', { length: 255 }).notNull(),
		sourceFilePath: varchar('source_file_path', { length: 500 }).notNull(),
		sourceFileSha256: varchar('source_file_sha256', { length: 64 }).notNull(),
		estadisticaFileName: varchar('estadistica_file_name', { length: 255 }).notNull(),
		estadisticaFilePath: varchar('estadistica_file_path', { length: 500 }).notNull(),
		estadisticaFileSha256: varchar('estadistica_file_sha256', { length: 64 }).notNull(),
		manifestFileName: varchar('manifest_file_name', { length: 255 }).notNull(),
		manifestFilePath: varchar('manifest_file_path', { length: 500 }).notNull(),
		manifestFileSha256: varchar('manifest_file_sha256', { length: 64 }).notNull(),
		rowCount: int('row_count').notNull().default(0),
		warningCount: int('warning_count').notNull().default(0),
		errorCount: int('error_count').notNull().default(0),
		createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
		savedAt: timestamp('saved_at', { fsp: 3 })
	},
	(table) => [
		index('admission_import_batches_uploaded_by_idx').on(table.uploadedByUserId),
		index('admission_import_batches_status_idx').on(table.status)
	]
);

export const admissions = mysqlTable(
	'admissions',
	{
		id: serial('id').primaryKey(),
		importBatchId: bigint('import_batch_id', { mode: 'number', unsigned: true }).references(
			() => admissionImportBatches.id
		),

		// Who was assigned
		studentId: bigint('student_id', { mode: 'number', unsigned: true })
			.notNull()
			.references(() => students.id),

		// To which career
		careerId: bigint('career_id', { mode: 'number', unsigned: true })
			.notNull()
			.references(() => careers.id),

		// Under which admission process (num_asignacion → last active code)
		procesoId: bigint('proceso_id', { mode: 'number', unsigned: true })
			.notNull()
			.references(() => proceso_admission.id),

		// Via which modality  (Moda_Ingre: PS / OPS / CP → mod_admission.code)
		modalityId: bigint('modality_id', { mode: 'number', unsigned: true })
			.notNull()
			.references(() => mod_admission.id),

		// The student's chosen option — mirrors careers.clave (e.g. 'GA', 'HEF', 'MM')
		// Kept as a plain varchar; you can't FK a virtual/generated column in MySQL
		opcion: varchar('opcion', { length: 5 }).notNull(),

		// OCRE process type for this admission
		ocreTypeId: bigint('ocre_type_id', { mode: 'number', unsigned: true }).references(
			() => ocre_types.id
		),

		// Temporal data
		periodoIngreso: varchar('periodo_ingreso', { length: 10 }).notNull(), // 'A2026' | 'U2026'
		fechaAsignacion: date('fecha_asignacion').notNull(),
		ano: int('ano').notNull(),
		proceso: int('proceso').notNull() // 1 = first assignment, 2 = reassignment
	},
	(table) => ({
		// Modalities are alternative offers for the same student/career/process assignment.
		uniq: unique('admissions_assignment_modality_unique').on(
			table.studentId, table.careerId, table.procesoId, table.modalityId
		),
		selectionScope: unique('admissions_selection_scope_unique').on(
			table.id, table.studentId, table.careerId, table.procesoId
		),
		fechaAsignacionIdx: index('admissions_fecha_asignacion_idx').on(table.fechaAsignacion),
		periodoFechaIdx: index('admissions_periodo_fecha_idx').on(
			table.periodoIngreso,
			table.fechaAsignacion
		)
	})
);

export const admissionSelections = mysqlTable('admission_selections', {
	studentId: bigint('student_id', { mode: 'number', unsigned: true }).notNull(),
	careerId: bigint('career_id', { mode: 'number', unsigned: true }).notNull(),
	procesoId: bigint('proceso_id', { mode: 'number', unsigned: true }).notNull(),
	admissionId: bigint('admission_id', { mode: 'number', unsigned: true }).notNull(),
	// Legacy reviews may not have an actor/date. Preserve that absence during backfill.
	selectedAt: timestamp('selected_at', { fsp: 3 }),
	selectedByUserId: varchar('selected_by_user_id', { length: 36 }).references(() => user.id)
}, (table) => [
	primaryKey({ columns: [table.studentId, table.careerId, table.procesoId] }),
	foreignKey({ name: 'admission_selections_scope_fk',
		columns: [table.admissionId, table.studentId, table.careerId, table.procesoId],
		foreignColumns: [admissions.id, admissions.studentId, admissions.careerId, admissions.procesoId]
	}),
	index('admission_selections_process_idx').on(table.procesoId)
]);

export const admissionProcessClosures = mysqlTable('admission_process_closures', {
	id: serial('id').primaryKey(),
	procesoId: bigint('proceso_id', { mode: 'number', unsigned: true }).notNull().references(() => proceso_admission.id),
	version: int('version').notNull(),
	closedAt: timestamp('closed_at', { fsp: 3 }).notNull(),
	closedByUserId: varchar('closed_by_user_id', { length: 36 }).notNull().references(() => user.id),
	reason: varchar('reason', { length: 500 }).notNull(),
	report: json('report').$type<import('../../admission-outcomes').EnrollmentReport>().notNull(),
	sha256: char('sha256', { length: 64 }).notNull()
}, (table) => [unique('admission_process_closures_version_unique').on(table.procesoId, table.version)]);

export const admissionProcessings = mysqlTable(
	'admission_processings',
	{
		id: serial('id').primaryKey(),
		admissionId: bigint('admission_id', { mode: 'number', unsigned: true })
			.notNull()
			.unique()
			.references(() => admissions.id),
		processingDate: date('processing_date').notNull(),
		planillaGeneratedAt: timestamp('planilla_generated_at', { fsp: 3 }).defaultNow().notNull(),
		generatedByUserId: varchar('generated_by_user_id', { length: 36 })
			.notNull()
			.references(() => user.id),
		status: varchar('status', { length: 32 }).notNull().default('pendiente'),
		reviewedAt: timestamp('reviewed_at', { fsp: 3 }),
		reviewedByUserId: varchar('reviewed_by_user_id', { length: 36 }).references(() => user.id),
		returnReason: varchar('return_reason', { length: 500 }),
		unlockedAt: timestamp('unlocked_at', { fsp: 3 }),
		unlockedByUserId: varchar('unlocked_by_user_id', { length: 36 }).references(() => user.id),
		unlockReason: varchar('unlock_reason', { length: 500 })
	},
	(table) => [
		index('admission_processings_date_status_idx').on(table.processingDate, table.status),
		index('admission_processings_generated_by_idx').on(table.generatedByUserId)
	]
);

export const appSettings = mysqlTable('app_settings', {
	key: varchar('key', { length: 64 }).primaryKey(),
	value: varchar('value', { length: 255 }).notNull(),
	updatedAt: timestamp('updated_at', { fsp: 3 }).defaultNow().notNull(),
	updatedByUserId: varchar('updated_by_user_id', { length: 36 }).references(() => user.id)
});
export * from './auth.schema';
