import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { eq, inArray } from 'drizzle-orm';
import { db } from '$lib/server/db';
import type { AuditContext } from '$lib/server/audit';
import { auditedTransaction, writeAuditLog } from '$lib/server/audit';
import { lockOpenProcesses, selectionScope, type AdmissionTransaction } from './enrollment';
import { normalizeStudentIdentity } from '$lib/student-identity';
import {
	admissionImportBatches,
	admissions,
	admissionSelections,
	careers,
	mod_admission,
	ocre_types,
	proceso_admission,
	students
} from '$lib/server/db/schema';

export type AdmissionPreviewIssue = {
	row: number;
	field: string;
	message: string;
};

export type AdmissionPreviewRow = {
	row: number;
	numAsignacion: string;
	existingAdmissionId: number | null;
	cedula: string;
	apellidosNombres: string;
	telefono: string | null;
	correo: string | null;
	genero: string | null;
	opcion: string;
	periodoIngreso: string;
	fechaAsignacion: string;
	modaIngreso: string;
	codOcre: string;
	ano: number | null;
	proceso: number | null;
	careerName: string | null;
	modalityName: string | null;
	ocreName: string | null;
	warnings: AdmissionPreviewIssue[];
	errors: AdmissionPreviewIssue[];
};

export type AdmissionPreview = {
	rows: AdmissionPreviewRow[];
	warnings: AdmissionPreviewIssue[];
	errors: AdmissionPreviewIssue[];
};

type RawAdmissionRow = Record<string, unknown>;

type FileWriteResult = {
	fileName: string;
	filePath: string;
	sha256: string;
	bytes: Buffer;
};

type ResolvedCatalogs = {
	processesByCode: Map<string, { id: number; code: string; closedAt: Date | null }>;
	careersByOfae: Map<string, { id: number; ofae: string; name: string | null }>;
	modalitiesByCode: Map<string, { id: number; code: string; name: string }>;
	ocreTypesByCode: Map<string, { id: number; code: string; name: string }>;
};

export const ADMISSION_UPLOAD_ROOT = path.resolve(process.cwd(), 'var', 'uploads', 'admisiones');

const requiredHeaders = [
	'Num_Asignacion',
	'Ced_estudiante',
	'Apel_Nom',
	'Periodo_ingreso',
	'Fecha_asignacion',
	'Opcion',
	'Moda_Ingre',
	'Cod_Ocre',
	'Ano',
	'Proceso'
];

function cleanString(value: unknown): string {
	return String(value ?? '').trim();
}

function cleanUpper(value: unknown): string {
	return cleanString(value).toUpperCase();
}

function normalizeCatalogCode(value: unknown): string {
	return cleanUpper(value).replace(/^\.+/, '').trim().replace(/\s+/g, '');
}

function normalizeProcessCode(value: unknown): string {
	const cleaned = cleanUpper(value);
	const matches = cleaned.match(/\.?\s*UA\d+\/\d{2}-\d{2}-\d{2}/g);
	const latestCode = matches?.at(-1) ?? cleaned;
	return normalizeCatalogCode(latestCode);
}

function emptyDotToNull(value: unknown): string | null {
	const cleaned = cleanString(value);
	if (!cleaned || cleaned === '.') return null;
	return cleaned;
}

function parseInteger(value: unknown): number | null {
	if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
	const cleaned = cleanString(value);
	if (!cleaned) return null;
	const parsed = Number(cleaned);
	return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function parseDateValue(value: unknown): string {
	if (value instanceof Date && !Number.isNaN(value.getTime())) {
		return value.toISOString().slice(0, 10);
	}

	if (typeof value === 'number' && Number.isFinite(value)) {
		const parsed = XLSX.SSF.parse_date_code(value);
		if (parsed) {
			const year = String(parsed.y).padStart(4, '0');
			const month = String(parsed.m).padStart(2, '0');
			const day = String(parsed.d).padStart(2, '0');
			return `${year}-${month}-${day}`;
		}
	}

	const cleaned = cleanString(value);
	const match = cleaned.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
	if (match) {
		const [, day, month, year] = match;
		return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
	}

	return cleaned;
}

function sanitizeFileName(fileName: string): string {
	return path.basename(fileName).replace(/[^\w.\-() ]+/g, '_');
}

function isUploadFile(value: FormDataEntryValue | null): value is File {
	return value instanceof File && value.size > 0;
}

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

// Leading bytes of each accepted type: .xlsx is a ZIP container, PDFs start with "%PDF-".
const fileSignatures: Record<'.xlsx' | '.pdf', number[]> = {
	'.xlsx': [0x50, 0x4b, 0x03, 0x04],
	'.pdf': [0x25, 0x50, 0x44, 0x46, 0x2d]
};

async function validateFile(
	file: FormDataEntryValue | null,
	extension: '.xlsx' | '.pdf',
	label: string
): Promise<File> {
	if (!isUploadFile(file)) {
		throw new Error(`Debe cargar el archivo ${label}.`);
	}
	if (path.extname(file.name).toLowerCase() !== extension) {
		throw new Error(`El archivo ${label} debe ser ${extension}.`);
	}
	if (file.size > MAX_UPLOAD_BYTES) {
		throw new Error(`El archivo ${label} supera ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
	}
	const signature = fileSignatures[extension];
	const head = new Uint8Array(await file.slice(0, signature.length).arrayBuffer());
	if (!signature.every((byte, index) => head[index] === byte)) {
		throw new Error(`El archivo ${label} no es un ${extension} válido.`);
	}

	return file;
}

// Each file is stored under a fixed per-role name, so two uploads with the same original name
// (e.g. both PDFs called "reporte.pdf") can no longer overwrite each other. The original name
// is kept only for display.
async function writeUploadFile(
	file: File,
	directory: string,
	storedName: string
): Promise<FileWriteResult> {
	await mkdir(directory, { recursive: true });

	const bytes = Buffer.from(await file.arrayBuffer());
	const sha256 = createHash('sha256').update(bytes).digest('hex');
	const filePath = path.join(directory, storedName);

	await writeFile(filePath, bytes, { flag: 'wx' });

	return { fileName: sanitizeFileName(file.name), filePath, sha256, bytes };
}

type StoredBatchFiles = {
	id: number;
	sourceFilePath: string;
	sourceFileSha256: string;
	estadisticaFilePath: string;
	estadisticaFileSha256: string;
	manifestFilePath: string;
	manifestFileSha256: string;
};

export class BatchIntegrityError extends Error {
	constructor() {
		super(
			'Los archivos de este lote cambiaron o faltan desde que se cargaron. No se puede usar; vuelva a cargar el lote.'
		);
	}
}

/**
 * Reads a batch's three files and checks each against the SHA-256 recorded at upload. Refuses
 * (and audits the refusal) when a file is missing, outside the upload root, or changed, so a
 * batch is only ever previewed or saved from the exact bytes that were uploaded.
 * Returns the admissions spreadsheet.
 */
export const BATCH_FILE_ROLES = ['source', 'estadistica', 'manifest'] as const;
export type BatchFileRole = (typeof BATCH_FILE_ROLES)[number];

function storedFile(batch: StoredBatchFiles, role: BatchFileRole) {
	if (role === 'source') return { role, filePath: batch.sourceFilePath, sha256: batch.sourceFileSha256 };
	if (role === 'estadistica')
		return { role, filePath: batch.estadisticaFilePath, sha256: batch.estadisticaFileSha256 };
	return { role, filePath: batch.manifestFilePath, sha256: batch.manifestFileSha256 };
}

/** The file's bytes if it is inside the upload root and matches its recorded SHA-256. */
type StoredFileCheck =
	| { ok: true; bytes: Buffer }
	| { ok: false; problem: 'outside_upload_root' | 'missing' | 'hash_mismatch' };

async function checkStoredFile(file: ReturnType<typeof storedFile>): Promise<StoredFileCheck> {
	const resolved = path.resolve(file.filePath);
	if (!resolved.startsWith(ADMISSION_UPLOAD_ROOT + path.sep))
		return { ok: false, problem: 'outside_upload_root' };
	const bytes = await readFile(resolved).catch(() => null);
	if (!bytes) return { ok: false, problem: 'missing' };
	if (createHash('sha256').update(bytes).digest('hex') !== file.sha256)
		return { ok: false, problem: 'hash_mismatch' };
	return { ok: true, bytes };
}

async function refuseBatch(
	batch: StoredBatchFiles,
	auditContext: AuditContext,
	problems: { role: string; problem: string }[]
): Promise<never> {
	await writeAuditLog(db, auditContext, {
		action: 'admission_import_batch.integrity_failed',
		entityType: 'admission_import_batch',
		entityId: batch.id,
		metadata: { problems },
		outcome: 'failure'
	});
	throw new BatchIntegrityError();
}

export async function readVerifiedBatchSource(batch: StoredBatchFiles, auditContext: AuditContext) {
	const problems: { role: string; problem: string }[] = [];
	let source: Buffer | null = null;
	for (const role of BATCH_FILE_ROLES) {
		const result = await checkStoredFile(storedFile(batch, role));
		if (!result.ok) problems.push({ role, problem: result.problem });
		else if (role === 'source') source = result.bytes;
	}
	if (problems.length || !source) return refuseBatch(batch, auditContext, problems);
	return source;
}

/** One of a batch's files, verified the same way; for viewing and downloading. */
export async function readVerifiedBatchFile(
	batch: StoredBatchFiles,
	role: BatchFileRole,
	auditContext: AuditContext
) {
	const result = await checkStoredFile(storedFile(batch, role));
	if (!result.ok) return refuseBatch(batch, auditContext, [{ role, problem: result.problem }]);
	return result.bytes;
}

/**
 * The spreadsheet's first sheet as text rows for display, read the same way as the import
 * (first sheet, dates as calendar dates). Dates are returned as ISO keys; the page formats them.
 */
export function readSheetForDisplay(buffer: Buffer, maxRows: number) {
	const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
	const sheetName = workbook.SheetNames[0];
	if (!sheetName) return { sheetName: '', sheetCount: 0, header: [], rows: [], totalRows: 0 };
	const matrix = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[sheetName], {
		header: 1,
		defval: '',
		blankrows: false
	});
	const cell = (value: unknown): { text: string; isDate?: true } =>
		value instanceof Date && !Number.isNaN(value.getTime())
			? { text: parseDateValue(value), isDate: true }
			: { text: cleanString(value) };
	const [header = [], ...body] = matrix;
	return {
		sheetName,
		sheetCount: workbook.SheetNames.length,
		header: header.map((value) => cleanString(value)),
		rows: body.slice(0, maxRows).map((row) => row.map(cell)),
		totalRows: body.length
	};
}

export async function createDraftBatch(
	formData: FormData,
	uploadedByUserId: string,
	auditContext: AuditContext
) {
	const sourceFile = await validateFile(formData.get('sourceFile'), '.xlsx', 'de admisiones');
	const estadisticaFile = await validateFile(formData.get('estadisticaFile'), '.pdf', 'estadistica');
	const manifestFile = await validateFile(formData.get('manifestFile'), '.pdf', 'lista de admitidos');

	const uploadDirectory = path.join(ADMISSION_UPLOAD_ROOT, randomUUID());
	try {
		return await storeDraftBatch(uploadDirectory, uploadedByUserId, auditContext, {
			sourceFile,
			estadisticaFile,
			manifestFile
		});
	} catch (error) {
		// No batch row points at these files; don't leave them behind.
		await rm(uploadDirectory, { recursive: true, force: true });
		throw error;
	}
}

async function storeDraftBatch(
	uploadDirectory: string,
	uploadedByUserId: string,
	auditContext: AuditContext,
	files: { sourceFile: File; estadisticaFile: File; manifestFile: File }
) {
	const [source, estadistica, manifest] = await Promise.all([
		writeUploadFile(files.sourceFile, uploadDirectory, 'admisiones.xlsx'),
		writeUploadFile(files.estadisticaFile, uploadDirectory, 'estadistica.pdf'),
		writeUploadFile(files.manifestFile, uploadDirectory, 'lista_de_admitidos.pdf')
	]);
	const preview = await previewAdmissionFile(source.bytes);

	const [result] = await auditedTransaction(auditContext, async (tx) => {
		const [insertResult] = await tx.insert(admissionImportBatches).values({
			uploadedByUserId,
			sourceFileName: source.fileName,
			sourceFilePath: source.filePath,
			sourceFileSha256: source.sha256,
			estadisticaFileName: estadistica.fileName,
			estadisticaFilePath: estadistica.filePath,
			estadisticaFileSha256: estadistica.sha256,
			manifestFileName: manifest.fileName,
			manifestFilePath: manifest.filePath,
			manifestFileSha256: manifest.sha256,
			rowCount: preview.rows.length,
			warningCount: preview.warnings.length,
			errorCount: preview.errors.length
		});

		if (auditContext) {
			await writeAuditLog(tx, auditContext, {
				action: 'admission_import_batch.created',
				entityType: 'admission_import_batch',
				entityId: insertResult.insertId,
				before: null,
				after: {
					id: insertResult.insertId,
					status: 'draft',
					rowCount: preview.rows.length,
					warningCount: preview.warnings.length,
					errorCount: preview.errors.length
				},
				metadata: {
					sourceFileName: source.fileName,
					sourceFileSha256: source.sha256,
					estadisticaFileName: estadistica.fileName,
					estadisticaFileSha256: estadistica.sha256,
					manifestFileName: manifest.fileName,
					manifestFileSha256: manifest.sha256
				}
			});
		}

		return [insertResult];
	});

	const batchId = Number(result.insertId);

	return {
		batchId,
		files: {
			sourceFileName: source.fileName,
			estadisticaFileName: estadistica.fileName,
			manifestFileName: manifest.fileName
		},
		preview
	};
}

export async function previewAdmissionFile(buffer: Buffer): Promise<AdmissionPreview> {
	const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
	const sheetName = workbook.SheetNames[0];
	if (!sheetName) throw new Error('El archivo de admisiones no tiene hojas.');

	const sheet = workbook.Sheets[sheetName];
	const rawRows = XLSX.utils.sheet_to_json<RawAdmissionRow>(sheet, { defval: '' });
	const headers = Object.keys(rawRows[0] ?? {});
	const missingHeaders = requiredHeaders.filter((header) => !headers.includes(header));
	if (missingHeaders.length > 0) {
		throw new Error(`Faltan columnas requeridas: ${missingHeaders.join(', ')}.`);
	}

	const catalogs = await loadCatalogs();
	const seenAdmissions = new Set<string>();
	const previewRows = rawRows.map((rawRow, index) =>
		buildPreviewRow(rawRow, index + 2, catalogs, seenAdmissions)
	);
	const groups = new Map<string, AdmissionPreviewRow[]>();
	for (const row of previewRows) {
		const key = `${row.cedula}:${row.opcion}:${row.numAsignacion}`;
		const group = groups.get(key) ?? []; group.push(row); groups.set(key, group);
	}
	for (const group of groups.values()) if (new Set(group.map((row) => row.modaIngreso)).size > 1)
		for (const row of group) row.warnings.push({ row: row.row, field: 'Moda_Ingre',
			message: 'El estudiante tiene varias modalidades para esta carrera y proceso. Solo podrá matricularse por una.' });
	await annotateStudentProfiles(previewRows, db);
	await annotateExistingAdmissions(previewRows, catalogs, db);
	const warnings = previewRows.flatMap((row) => row.warnings);
	const errors = previewRows.flatMap((row) => row.errors);

	return { rows: previewRows, warnings, errors };
}

async function loadCatalogs(): Promise<ResolvedCatalogs> {
	const [processRows, careerRows, modalityRows, ocreTypeRows] = await Promise.all([
		db.select({ id: proceso_admission.id, code: proceso_admission.code, closedAt: proceso_admission.closedAt }).from(proceso_admission),
		db.select({ id: careers.id, ofae: careers.ofae, name: careers.todo }).from(careers),
		db
			.select({ id: mod_admission.id, code: mod_admission.code, name: mod_admission.name })
			.from(mod_admission),
		db.select({ id: ocre_types.id, code: ocre_types.code, name: ocre_types.name }).from(ocre_types)
	]);

	return {
		processesByCode: new Map(processRows.map((row) => [normalizeCatalogCode(row.code), row])),
		careersByOfae: new Map(careerRows.map((row) => [normalizeCatalogCode(row.ofae), row])),
		modalitiesByCode: new Map(modalityRows.map((row) => [normalizeCatalogCode(row.code), row])),
		ocreTypesByCode: new Map(ocreTypeRows.map((row) => [normalizeCatalogCode(row.code), row]))
	};
}

function addRequiredError(
	errors: AdmissionPreviewIssue[],
	row: number,
	field: string,
	value: string
) {
	if (!value) errors.push({ row, field, message: `${field} es requerido.` });
}

function buildPreviewRow(
	rawRow: RawAdmissionRow,
	rowNumber: number,
	catalogs: ResolvedCatalogs,
	seenAdmissions: Set<string>
): AdmissionPreviewRow {
	const warnings: AdmissionPreviewIssue[] = [];
	const errors: AdmissionPreviewIssue[] = [];
	const numAsignacion = normalizeProcessCode(rawRow.Num_Asignacion);
	const originalCedula = cleanUpper(rawRow.Ced_estudiante);
	const cedula = normalizeStudentIdentity(originalCedula) ?? originalCedula;
	if (!normalizeStudentIdentity(originalCedula)) errors.push({ row: rowNumber, field: 'Ced_estudiante',
		message: 'Cédula inválida: indique V o E y entre 1 y 9 dígitos; se permiten espacios, puntos y guiones.' });
	const apellidosNombres = cleanString(rawRow.Apel_Nom);
	const telefono = emptyDotToNull(rawRow.Telefono);
	const correo = emptyDotToNull(rawRow.Correo_e);
	const genero = emptyDotToNull(rawRow.Sex);
	const opcion = normalizeCatalogCode(rawRow.Opcion);
	const periodoIngreso = cleanUpper(rawRow.Periodo_ingreso);
	const fechaAsignacion = parseDateValue(rawRow.Fecha_asignacion);
	const modaIngreso = normalizeCatalogCode(rawRow.Moda_Ingre);
	const codOcre = normalizeCatalogCode(rawRow.Cod_Ocre);
	const ano = parseInteger(rawRow.Ano);
	const proceso = parseInteger(rawRow.Proceso);

	addRequiredError(errors, rowNumber, 'Num_Asignacion', numAsignacion);
	addRequiredError(errors, rowNumber, 'Ced_estudiante', cedula);
	addRequiredError(errors, rowNumber, 'Apel_Nom', apellidosNombres);
	addRequiredError(errors, rowNumber, 'Periodo_ingreso', periodoIngreso);
	addRequiredError(errors, rowNumber, 'Fecha_asignacion', fechaAsignacion);
	addRequiredError(errors, rowNumber, 'Opcion', opcion);
	addRequiredError(errors, rowNumber, 'Moda_Ingre', modaIngreso);
	addRequiredError(errors, rowNumber, 'Cod_Ocre', codOcre);
	if (ano === null)
		errors.push({ row: rowNumber, field: 'Ano', message: 'Ano debe ser numerico.' });
	if (proceso === null)
		errors.push({ row: rowNumber, field: 'Proceso', message: 'Proceso debe ser numerico.' });
	if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaAsignacion)) {
		errors.push({
			row: rowNumber,
			field: 'Fecha_asignacion',
			message: 'Fecha_asignacion debe ser una fecha valida.'
		});
	}

	if (cleanString(rawRow.Telefono) === '.') {
		warnings.push({
			row: rowNumber,
			field: 'Telefono',
			message: 'Telefono contiene solo un punto y se guardara vacio.'
		});
	}
	if (cleanString(rawRow.Correo_e) === '.') {
		warnings.push({
			row: rowNumber,
			field: 'Correo_e',
			message: 'Correo_e contiene solo un punto y se guardara vacio.'
		});
	}

	const process = catalogs.processesByCode.get(numAsignacion) ?? null;
	const career = catalogs.careersByOfae.get(opcion) ?? null;
	const modality = catalogs.modalitiesByCode.get(modaIngreso) ?? null;
	const ocreType = catalogs.ocreTypesByCode.get(codOcre) ?? null;
	if (process?.closedAt) errors.push({ row: rowNumber, field: 'Num_Asignacion', message: 'El proceso está cerrado. Debe reabrirlo antes de cargar admisiones.' });

	if (numAsignacion && !process)
		errors.push({
			row: rowNumber,
			field: 'Num_Asignacion',
			message: `No existe el proceso ${numAsignacion}.`
		});
	if (opcion && !career)
		errors.push({
			row: rowNumber,
			field: 'Opcion',
			message: `No existe una carrera con codigo OFAE ${opcion}.`
		});
	if (modaIngreso && !modality)
		errors.push({
			row: rowNumber,
			field: 'Moda_Ingre',
			message: `No existe la modalidad ${modaIngreso}.`
		});
	if (codOcre && !ocreType)
		errors.push({
			row: rowNumber,
			field: 'Cod_Ocre',
			message: `No existe el tipo OCRE ${codOcre}.`
		});

	const duplicateKey = `${cedula}:${opcion}:${numAsignacion}:${modaIngreso}`;
	if (seenAdmissions.has(duplicateKey)) {
		errors.push({
			row: rowNumber,
			field: 'Ced_estudiante',
			message: 'Admision duplicada dentro del archivo.'
		});
	}
	seenAdmissions.add(duplicateKey);

	return {
		row: rowNumber,
		existingAdmissionId: null,
		numAsignacion,
		cedula,
		apellidosNombres,
		telefono,
		correo,
		genero,
		opcion,
		periodoIngreso,
		fechaAsignacion,
		modaIngreso,
		codOcre,
		ano,
		proceso,
		careerName: career?.name ?? null,
		modalityName: modality?.name ?? null,
		ocreName: ocreType?.name ?? null,
		warnings,
		errors
	};
}

export async function saveAdmissionBatch(batchId: number, auditContext: AuditContext) {
	const [batch] = await db
		.select()
		.from(admissionImportBatches)
		.where(eq(admissionImportBatches.id, batchId))
		.limit(1);

	if (!batch) throw new Error('No existe el lote de admisiones.');
	if (batch.status !== 'draft') throw new Error('Este lote ya fue guardado.');

	const preview = await previewAdmissionFile(await readVerifiedBatchSource(batch, auditContext));
	if (preview.errors.length > 0) {
		await auditedTransaction(auditContext, (tx) =>
			tx
				.update(admissionImportBatches)
				.set({
					rowCount: preview.rows.length,
					warningCount: preview.warnings.length,
					errorCount: preview.errors.length
				})
				.where(eq(admissionImportBatches.id, batchId))
		);
		throw new Error('No se puede guardar un lote con errores.');
	}

	const catalogs = await loadCatalogs();
	const counts = await auditedTransaction(auditContext, async (tx) => {
		await lockOpenProcesses(tx, preview.rows.map((row) => catalogs.processesByCode.get(row.numAsignacion)!.id));
		// Re-check under a row lock: two concurrent saves of the same draft both pass the check
		// above, but only the first to lock the row may insert.
		const [locked] = await tx
			.select({ status: admissionImportBatches.status })
			.from(admissionImportBatches)
			.where(eq(admissionImportBatches.id, batchId))
			.for('update');
		if (locked?.status !== 'draft') throw new Error('Este lote ya fue guardado.');
		// Another batch may have saved since preview. Recheck under the mutation locks.
		await annotateExistingAdmissions(preview.rows, catalogs, tx, false);
		if (preview.rows.some((row) => row.errors.length)) throw new Error('Una admisión existente contiene datos distintos. Revise nuevamente la vista previa.');
		let inserted = 0;
		let skipped = 0;

		for (const row of preview.rows) {
			if (row.existingAdmissionId !== null) { skipped++; continue; }
			const process = catalogs.processesByCode.get(row.numAsignacion);
			const career = catalogs.careersByOfae.get(row.opcion);
			const modality = catalogs.modalitiesByCode.get(row.modaIngreso);
			const ocreType = catalogs.ocreTypesByCode.get(row.codOcre);

			if (!process || !career || !modality) {
				throw new Error(`La fila ${row.row} no tiene referencias validas.`);
			}

			let [student] = await tx
				.select({ id: students.id })
				.from(students)
				.where(eq(students.identityKey, row.cedula))
				.limit(1);
			if (!student) {
				const [created] = await tx.insert(students).values({ cedula: row.cedula,
					apellidos_nombres: row.apellidosNombres, telefono: row.telefono, correo: row.correo, genero: row.genero });
				student = { id: Number(created.insertId) };
			}

			if (!student) throw new Error(`No se pudo guardar el estudiante de la fila ${row.row}.`);

			await tx.insert(admissions).values({
				importBatchId: batchId,
				studentId: student.id,
				careerId: career.id,
				procesoId: process.id,
				modalityId: modality.id,
				opcion: row.opcion,
				ocreTypeId: ocreType?.id ?? null,
				periodoIngreso: row.periodoIngreso,
				fechaAsignacion: new Date(`${row.fechaAsignacion}T00:00:00`),
				ano: row.ano ?? 0,
				proceso: row.proceso ?? 0
			});
			inserted++;
		}

		await tx
			.update(admissionImportBatches)
			.set({
				status: 'saved',
				rowCount: preview.rows.length,
				warningCount: preview.warnings.length,
				errorCount: 0,
				savedAt: new Date()
			})
			.where(eq(admissionImportBatches.id, batchId));

		if (auditContext) {
			await writeAuditLog(tx, auditContext, {
				action: 'admission_import_batch.saved',
				entityType: 'admission_import_batch',
				entityId: batchId,
				before: {
					status: batch.status,
					rowCount: batch.rowCount,
					warningCount: batch.warningCount,
					errorCount: batch.errorCount,
					savedAt: batch.savedAt
				},
				after: {
					status: 'saved',
					rowCount: preview.rows.length,
					warningCount: preview.warnings.length,
					errorCount: 0
				},
				metadata: { insertedAdmissionCount: inserted, skippedAdmissionCount: skipped }
			});
		}
		return { inserted, skipped };
	});

	return { saved: true, rowCount: preview.rows.length, insertedCount: counts.inserted, skippedCount: counts.skipped, warningCount: preview.warnings.length };
}

async function annotateExistingAdmissions(rows: AdmissionPreviewRow[], catalogs: ResolvedCatalogs, reader: Pick<AdmissionTransaction, 'select'>, warn = true) {
	const cedulas = [...new Set(rows.map((row) => row.cedula))];
	if (cedulas.length === 0) return;
	const existing = [];
	for (let i = 0; i < cedulas.length; i += 1000) existing.push(...await reader
		.select({ admission: admissions, cedula: students.identityKey, selectedId: admissionSelections.admissionId }).from(admissions)
		.innerJoin(students, eq(students.id, admissions.studentId))
		.leftJoin(admissionSelections, selectionScope())
		.where(inArray(students.identityKey, cedulas.slice(i, i + 1000))));
	const groups = new Map<string, typeof existing>();
	for (const item of existing) {
		const key = `${item.cedula}:${item.admission.careerId}:${item.admission.procesoId}`;
		const group = groups.get(key) ?? []; group.push(item); groups.set(key, group);
	}
	for (const row of rows) {
		const process = catalogs.processesByCode.get(row.numAsignacion);
		const career = catalogs.careersByOfae.get(row.opcion);
		const modality = catalogs.modalitiesByCode.get(row.modaIngreso);
		const group = groups.get(`${row.cedula}:${career?.id}:${process?.id}`) ?? [];
		const same = group.find((item) => item.admission.modalityId === modality?.id)?.admission;
		row.existingAdmissionId = same?.id ?? null;
		if (same) {
			const matches = same.periodoIngreso === row.periodoIngreso && same.fechaAsignacion.toISOString().slice(0, 10) === row.fechaAsignacion
				&& same.ano === row.ano && same.proceso === row.proceso && same.opcion === row.opcion
				&& same.ocreTypeId === (catalogs.ocreTypesByCode.get(row.codOcre)?.id ?? null);
			if (!matches) row.errors.push({ row: row.row, field: 'Moda_Ingre', message: 'Ya existe esta admisión y modalidad con datos distintos. No se sobrescribirá.' });
			else if (warn) row.warnings.push({ row: row.row, field: 'Moda_Ingre', message: `La admisión #${same.id} ya existe. Se omitirá sin modificarla.` });
		} else if (group.length && warn) row.warnings.push({ row: row.row, field: 'Moda_Ingre', message: group[0].selectedId !== null
			? 'Ya existe una modalidad seleccionada para esta carrera y proceso. Esta alternativa quedará como No matriculado — otra modalidad seleccionada.'
			: 'Ya existe otra modalidad para este estudiante, carrera y proceso. Solo podrá matricularse por una.' });
	}
}

async function annotateStudentProfiles(rows: AdmissionPreviewRow[], reader: Pick<AdmissionTransaction, 'select'>) {
	const keys = [...new Set(rows.map((row) => row.cedula).filter((value) => normalizeStudentIdentity(value)))];
	const profiles = new Map<string, { name: string; phone: string | null; email: string | null; gender: string | null }>();
	for (let i = 0; i < keys.length; i += 1000) {
		const existing = await reader.select({ key: students.identityKey, name: students.apellidos_nombres,
			phone: students.telefono, email: students.correo, gender: students.genero }).from(students)
			.where(inArray(students.identityKey, keys.slice(i, i + 1000)));
		for (const profile of existing) profiles.set(profile.key, profile);
	}
	for (const row of rows) {
		const profile = profiles.get(row.cedula);
		if (profile && (profile.name !== row.apellidosNombres || profile.phone !== row.telefono
			|| profile.email !== row.correo || profile.gender !== row.genero)) {
			row.warnings.push({ row: row.row, field: 'Apel_Nom / contacto',
				message: 'Los datos personales difieren de los ya registrados o de la primera fila del estudiante. Se conservarán los datos originales; las correcciones se realizan en el detalle del estudiante.' });
		} else if (!profile) profiles.set(row.cedula, { name: row.apellidosNombres, phone: row.telefono, email: row.correo, gender: row.genero });
	}
}

export class DraftBatchDeleteError extends Error {}

/**
 * Discards a draft upload batch (admin only — enforced in hooks.server.ts and by the caller).
 * Only drafts can go: a saved batch has admissions pointing at it and is part of the record.
 * The row is deleted under a lock so a concurrent save cannot slip in between the check and
 * the delete. The audit event keeps the file names and SHA-256s, so what was discarded stays
 * traceable after its files are removed.
 */
export async function deleteDraftBatch(batchId: number, reason: string, auditContext: AuditContext) {
	const deleted = await auditedTransaction(auditContext, async (tx) => {
		const [batch] = await tx
			.select()
			.from(admissionImportBatches)
			.where(eq(admissionImportBatches.id, batchId))
			.for('update');

		if (!batch) throw new DraftBatchDeleteError('No existe el lote de admisiones.');
		if (batch.status !== 'draft') {
			throw new DraftBatchDeleteError('Solo se pueden eliminar lotes en borrador.');
		}

		// A draft never has admissions; refuse rather than orphan or cascade if one somehow does.
		const [linked] = await tx
			.select({ id: admissions.id })
			.from(admissions)
			.where(eq(admissions.importBatchId, batchId))
			.limit(1);
		if (linked) {
			throw new DraftBatchDeleteError('El lote tiene admisiones asociadas y no se puede eliminar.');
		}

		await writeAuditLog(tx, auditContext, {
			action: 'admission_import_batch.deleted',
			entityType: 'admission_import_batch',
			entityId: batchId,
			before: {
				id: batch.id,
				status: batch.status,
				uploadedByUserId: batch.uploadedByUserId,
				rowCount: batch.rowCount,
				warningCount: batch.warningCount,
				errorCount: batch.errorCount,
				createdAt: batch.createdAt
			},
			after: null,
			metadata: {
				reason,
				sourceFileName: batch.sourceFileName,
				sourceFileSha256: batch.sourceFileSha256,
				estadisticaFileName: batch.estadisticaFileName,
				estadisticaFileSha256: batch.estadisticaFileSha256,
				manifestFileName: batch.manifestFileName,
				manifestFileSha256: batch.manifestFileSha256
			}
		});

		await tx.delete(admissionImportBatches).where(eq(admissionImportBatches.id, batchId));
		return batch;
	});

	// Files go only after the delete committed. Each batch has its own upload directory; only
	// remove it when it is strictly inside the upload root. A leftover directory is harmless
	// (nothing points at it), so a failure here is logged, not surfaced.
	const directory = path.resolve(path.dirname(deleted.sourceFilePath));
	if (directory.startsWith(ADMISSION_UPLOAD_ROOT + path.sep)) {
		await rm(directory, { recursive: true, force: true }).catch((error) => {
			console.error(`No se pudieron borrar los archivos del lote ${batchId}:`, error);
		});
	}

	return { batchId };
}
