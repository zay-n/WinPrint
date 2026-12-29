/**
 * DriveService.ts — Drive workflow service.
 *
 * Keeps Drive API transport and CSV parsing independent from Zustand and UI.
 * This service lists and downloads source CSV files and moves printed ones to
 * the Printed folder. It never prints.
 *
 * TOKEN HANDLING:
 *  Access tokens are obtained internally by DriveClient via GoogleAuthService.
 *  No accessToken is accepted as a parameter here. All Drive operations
 *  automatically obtain a fresh token and handle 401 recovery.
 */

import type { Receipt } from '../../models/Receipt';
import { parseCsv } from '../csv/CsvReader';
import { groupTransactions } from '../csv/TransactionGrouper';
import * as DriveClient from './DriveClient';
import { DriveApiError } from './DriveClient';
import type { DriveFile } from './DriveClient';

export interface ParsedDriveCsv {
  file: DriveFile;
  receipts: Receipt[];
  malformedRows: number[];
}

export async function listFolders(
  parentId = 'root',
): Promise<DriveFile[]> {
  return DriveClient.listFolders(parentId);
}

export async function listCsvFiles(
  folderId: string,
): Promise<DriveFile[]> {
  return DriveClient.listCsvFiles(folderId);
}

export async function getFileMetadata(
  fileId: string,
): Promise<DriveFile> {
  return DriveClient.getFileMetadata(fileId);
}

export async function downloadAndParseCsv(
  file: DriveFile,
): Promise<ParsedDriveCsv> {
  const csvText = await DriveClient.downloadFileAsText(file.id);
  const { headers, rows, malformedRows } = parseCsv(csvText);

  if (headers.length === 0) {
    throw new Error('The CSV file is empty or does not contain a header row.');
  }
  if (!headers.includes('transtype') || !headers.includes('transno')) {
    throw new Error('The CSV is missing required Winsoft columns: transtype and transno.');
  }
  if (malformedRows.length > 0) {
    throw new Error(
      `The CSV has malformed row${malformedRows.length === 1 ? '' : 's'}: ${malformedRows.join(', ')}.`,
    );
  }

  const receipts = groupTransactions(rows).map(receipt => ({
    ...receipt,
    sourceFile: {
      driveFileId: file.id,
      driveFileName: file.name,
    },
  }));

  return { file, receipts, malformedRows };
}

export async function moveFile(
  fileId: string,
  currentParentId: string,
  newParentId: string,
): Promise<DriveFile> {
  if (!fileId || !currentParentId || !newParentId) {
    throw new Error('Cannot archive this CSV: file, Incoming folder, or Printed folder ID is missing.');
  }
  if (currentParentId === newParentId) {
    throw new Error('The Printed folder must be different from the Incoming folder.');
  }

  const [file, destination] = await Promise.all([
    DriveClient.getFileMetadata(fileId),
    // Tell a missing Printed folder apart from a missing CSV.
    DriveClient.getFileMetadata(newParentId).catch((error: unknown) => {
      if (error instanceof DriveApiError && error.kind === 'NOT_FOUND') {
        throw new DriveApiError(404, 'The Printed folder was not found.', 'FOLDER_UNAVAILABLE');
      }
      throw error;
    }),
  ]);
  if (file.trashed) {
    throw new DriveApiError(404, `CSV file "${file.name}" is in Drive trash.`);
  }
  if (destination.trashed || destination.mimeType !== 'application/vnd.google-apps.folder') {
    throw new DriveApiError(
      404,
      `The selected Printed folder "${destination.name}" is unavailable or is not a folder.`,
      'FOLDER_UNAVAILABLE',
    );
  }

  const isInDestination = (candidate: DriveFile) =>
    Boolean(candidate.parents?.includes(newParentId) && !candidate.parents.includes(currentParentId));

  const parents = file.parents ?? [];
  // A prior move may have succeeded even if its response was lost. Treat the
  // confirmed destination parent as success so an archive retry is idempotent.
  if (isInDestination(file)) {
    return file;
  }
  if (!parents.includes(currentParentId)) {
    throw new DriveApiError(
      409,
      `CSV file "${file.name}" is no longer in the configured Incoming folder. Current parent IDs: ${parents.join(', ') || 'none'}.`,
      'MOVED_ELSEWHERE',
    );
  }

  let moveError: unknown;
  try {
    const updated = await DriveClient.moveFile(fileId, currentParentId, newParentId);
    if (isInDestination(updated)) return updated;
  } catch (error: unknown) {
    // Only a lost reply or a server fault leaves the outcome unknown.
    const unknownOutcome = error instanceof DriveApiError &&
      (error.kind === 'NETWORK' || error.kind === 'SERVER');
    if (!unknownOutcome) throw error;
    moveError = error;
  }

  // The reply was lost or did not confirm the move: ask Drive where the file is
  // instead of sending the move again.
  try {
    const verified = await DriveClient.getFileMetadata(fileId);
    if (isInDestination(verified)) return verified;
  } catch (error: unknown) {
    throw moveError ?? error;
  }
  if (moveError) throw moveError;
  throw new DriveApiError(
    409,
    `Drive did not confirm moving CSV file "${file.name}" from Incoming to Printed.`,
  );
}
