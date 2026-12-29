/**
 * Archive + Google Drive authorization, end to end: the real store, DriveService,
 * DriveClient and GoogleAuthService run against a fake native Google module and
 * a fake Drive. Only the network, Google Play services and the printer are fake.
 */
import {GoogleSignin} from '@react-native-google-signin/google-signin';
import {useAppStore} from '../store/useAppStore';
import * as FirebaseAuthService from '../services/auth/FirebaseAuthService';
import * as GoogleAuthService from '../services/auth/GoogleAuthService';
import * as DriveClient from '../services/drive/DriveClient';
import {PrinterService} from '../services/printer/PrinterService';
import type {Receipt} from '../models/Receipt';

jest.mock('@react-native-google-signin/google-signin', () => ({
  GoogleSignin: {
    configure: jest.fn(), hasPlayServices: jest.fn(), signIn: jest.fn(), signOut: jest.fn(),
    signInSilently: jest.fn(), getTokens: jest.fn(), clearCachedAccessToken: jest.fn(),
    getCurrentUser: jest.fn(), hasPreviousSignIn: jest.fn(),
  },
  isSuccessResponse: (r: {type: string}) => r.type === 'success',
  statusCodes: {SIGN_IN_CANCELLED: 'SIGN_IN_CANCELLED', IN_PROGRESS: 'IN_PROGRESS'},
}));
jest.mock('../services/printer/PrinterService', () => ({
  PrinterService: {getAdapter: jest.fn(), getThermalAdapter: jest.fn()},
}));

const FULL = 'https://www.googleapis.com/auth/drive';
const READONLY = 'https://www.googleapis.com/auth/drive.readonly';
const FOLDER = 'application/vnd.google-apps.folder';
const google = GoogleSignin as jest.Mocked<typeof GoogleSignin>;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

// ── Fake Google account ─────────────────────────────────────────────────────
let account: {scopes: string[]; cached: string; next: number; canRenew: boolean; offline: boolean};
let consent: 'grant' | 'cancel';
let pendingGetTokens: ((e: unknown) => void) | null;
const user = () => ({user: {id: 'g', email: 'u@example.com', name: 'U', photo: null}, idToken: 'id', scopes: account.scopes});

// ── Fake Drive ──────────────────────────────────────────────────────────────
let validTokens: Set<string>;
let parents: Record<string, string[]>;
let missing: Set<string>;
let patchFault: null | (() => Response | 'drop-before' | 'drop-after');
let requests: {method: string; id: string; token: string}[];

const reply = (status: number, body: unknown) => ({
  ok: status < 300, status, statusText: `HTTP ${status}`,
  json: async () => body, text: async () => JSON.stringify(body),
}) as unknown as Response;
const fail = (status: number, reason: string) =>
  reply(status, {error: {code: status, message: `secret detail ${reason}`, errors: [{reason}]}});
const patches = () => requests.filter(r => r.method === 'PATCH');

const fakeFetch = jest.fn(async (input: string, options: any = {}): Promise<Response> => {
  await tick();
  const url = new URL(input);
  const id = decodeURIComponent(url.pathname.split('/files')[1]?.slice(1) ?? '');
  const method = options.method ?? 'GET';
  const token = String(options.headers.Authorization).replace('Bearer ', '');
  requests.push({method, id, token});
  if (!validTokens.has(token)) return fail(401, 'authError');
  if (!id) return reply(200, {files: []});
  if (missing.has(id)) return fail(404, 'notFound');
  if (method === 'PATCH') {
    // What Google really answers when a drive.readonly token is used to move a file.
    if (!account.scopes.includes(FULL)) return fail(403, 'insufficientPermissions');
    const fault = patchFault?.();
    if (fault === 'drop-before') throw new TypeError('Network request failed');
    if (fault && fault !== 'drop-after') return fault;
    parents[id] = [url.searchParams.get('addParents')!];
    if (fault === 'drop-after') throw new TypeError('Network request failed');
  }
  const isFolder = id === 'incoming' || id === 'printed';
  return reply(200, {id, name: id, mimeType: isFolder ? FOLDER : 'text/csv', parents: parents[id] ?? ['root']});
});

const receipt = (n: string, fileId = 'f1') => ({
  sourceRows: [], transactionType: 'INVOICE', transactionNumber: n, date: '01/10/2023',
  customer: {name: 'Acme Private Customer'}, financials: {total: 1}, additional: {}, items: [],
  sourceFile: {driveFileId: fileId, driveFileName: '120457.csv'},
}) as unknown as Receipt;
const st = () => useAppStore.getState();
const progress = (id = 'f1') => st().csvProgress[id];
const print = jest.fn(async () => ({success: true}));
const printAll = async (count = 1, fileId = 'f1') => {
  st().prepareCsvForQueue(fileId, 'incoming', count);
  for (let i = 1; i <= count; i++) st().enqueueReceipt(receipt(String(i), fileId));
  await st().processQueue();
};
const logs: string[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  logs.length = 0;
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args) => { logs.push(args.map(String).join(' ')); });
  }
  account = {scopes: [FULL], cached: 'tok-1', next: 2, canRenew: true, offline: false};
  consent = 'grant';
  pendingGetTokens = null;
  validTokens = new Set(['tok-1']);
  parents = {f1: ['incoming'], f2: ['incoming'], f3: ['incoming']};
  missing = new Set();
  patchFault = null;
  requests = [];
  globalThis.fetch = fakeFetch as unknown as typeof fetch;

  // Like the native module: an overlapping getTokens() rejects the earlier one.
  google.getTokens.mockImplementation(() => {
    pendingGetTokens?.({code: 'ASYNC_OP_IN_PROGRESS', message: 'overwritten'});
    return new Promise((resolve, reject) => {
      pendingGetTokens = reject;
      void tick().then(() => {
        pendingGetTokens = null;
        if (account.cached) return resolve({accessToken: account.cached, idToken: 'id'});
        if (account.offline) return reject({code: 'getTokens', message: 'NetworkError'});
        if (!account.canRenew) return reject({code: 'getTokens', message: 'NeedPermission'});
        account.cached = `tok-${account.next++}`;
        validTokens.add(account.cached);
        resolve({accessToken: account.cached, idToken: 'id'});
      });
    });
  });
  google.clearCachedAccessToken.mockImplementation(async token => {
    if (account.cached === token) account.cached = '';
    return null;
  });
  google.hasPreviousSignIn.mockReturnValue(true);
  google.getCurrentUser.mockImplementation(() => user() as any);
  google.signInSilently.mockImplementation(async () => {
    if (!account.canRenew) throw {code: '4', message: 'SIGN_IN_REQUIRED'};
    return {type: 'success', data: user()} as any;
  });
  google.signIn.mockImplementation(async () => {
    if (consent === 'cancel') return {type: 'cancelled', data: null} as any;
    account = {...account, scopes: [FULL], cached: '', canRenew: true};
    return {type: 'success', data: user()} as any;
  });

  (PrinterService.getAdapter as jest.Mock).mockReturnValue({print});
  useAppStore.setState({
    user: {id: 'firebase-uid', email: 'u@example.com', name: 'U', photo: null},
    sourceFolderId: 'incoming', archiveFolderId: 'printed',
    queue: [], csvProgress: {}, heldRecords: {}, reprintHistory: [], receipts: [], lastParsedFileId: null,
    csvFiles: [], archiveFiles: [], driveNeedsReauth: false, driveAccessChecked: false, driveError: null,
  });
});
afterEach(async () => {
  await tick(); await tick(); await tick(); await tick();
  jest.restoreAllMocks();
});

const expire = () => { validTokens.delete('tok-1'); };
const expectPrintedUntouched = (count = 1) => {
  expect(print).toHaveBeenCalledTimes(count);
  expect(st().queue.map(q => q.status)).toEqual(Array(count).fill('PRINTED'));
};

describe('archive authorization', () => {
  it('requests the Drive scope that allows moving files', () => {
    GoogleAuthService.configure();
    expect(google.configure).toHaveBeenLastCalledWith(expect.objectContaining({scopes: [FULL]}));
  });

  it('archives with a valid access token, only after every receipt printed', async () => {
    st().prepareCsvForQueue('f1', 'incoming', 2);
    st().enqueueReceipt(receipt('1'));
    await st().processQueue();
    expect(patches()).toHaveLength(0);
    st().enqueueReceipt(receipt('2'));
    await st().processQueue();
    expect(progress().archiveStatus).toBe('ARCHIVED');
    expect(parents.f1).toEqual(['printed']);
    expect(patches()).toHaveLength(1);
    expect(google.signInSilently).not.toHaveBeenCalled(); // token calls never overlapped
    expectPrintedUntouched(2);
  });

  it('renews an expired token silently and archives', async () => {
    expire();
    await printAll();
    expect(progress().archiveStatus).toBe('ARCHIVED');
    expect(google.clearCachedAccessToken).toHaveBeenCalledWith('tok-1');
    expect(google.signIn).not.toHaveBeenCalled();
    expect(patches().map(p => p.token)).toEqual(['tok-2']);
    expectPrintedUntouched();
  });

  it('asks to reconnect when silent renewal fails, then retries only the move', async () => {
    expire();
    account.canRenew = false;
    await printAll();
    expect(progress()).toMatchObject({archiveStatus: 'FAILED', archiveNeedsReconnect: true, printedCount: 1});
    expect(progress().archiveError).toMatch(/Reconnect Google Drive/);
    expect(st().driveNeedsReauth).toBe(true);
    expect(google.signIn).not.toHaveBeenCalled();
    expectPrintedUntouched();
    const history = st().queue;
    const appUser = st().user;

    await expect(st().reconnectAndRetryArchive('f1')).resolves.toBe(true);
    expect(progress()).toMatchObject({archiveStatus: 'ARCHIVED', archiveError: undefined});
    expect(st().driveNeedsReauth).toBe(false);
    expect(st().queue).toBe(history);
    expect(st().user).toBe(appUser); // Firebase session untouched
    expectPrintedUntouched();
  });

  it('read-only access: reports the missing permission, and reconnecting really asks for it', async () => {
    account.scopes = [READONLY]; // every account connected before this fix
    await printAll();
    expect(patches()).toHaveLength(1); // 403 is not retried as if the token had expired
    expect(google.clearCachedAccessToken).not.toHaveBeenCalled();
    expect(progress()).toMatchObject({archiveStatus: 'FAILED', archiveNeedsReconnect: true});
    expect(progress().archiveError).toMatch(/permission to move files/);

    await st().reconnectAndRetryArchive('f1');
    expect(google.signIn).toHaveBeenCalledTimes(1);
    expect(progress().archiveStatus).toBe('ARCHIVED');
    expectPrintedUntouched();
  });

  it('keeps the pending archive when the user cancels reconnecting', async () => {
    account.scopes = [READONLY];
    await printAll();
    consent = 'cancel';
    await expect(st().reconnectAndRetryArchive('f1')).resolves.toBe(false);
    expect(progress()).toMatchObject({archiveStatus: 'FAILED', archiveNeedsReconnect: true});
    expect(patches()).toHaveLength(1);
    expectPrintedUntouched();
  });

  it.each([
    ['permission denied', 403, 'insufficientFilePermissions', /Editor access/],
    ['rate limit', 403, 'userRateLimitExceeded', /busy/],
    ['server failure', 503, 'backendError', /temporarily unavailable/],
  ])('%s is not an authorization failure', async (_name, status, reason, text) => {
    patchFault = () => fail(status, reason);
    await printAll();
    expect(progress().archiveStatus).toBe('FAILED');
    expect(progress().archiveNeedsReconnect).toBeFalsy();
    expect(progress().archiveError).toMatch(text);
    expect(progress().archiveError).not.toMatch(/secret detail|Drive API error|\d{3}/);
    expect(st().driveNeedsReauth).toBe(false);
    expect(patches()).toHaveLength(1);
    expect(google.clearCachedAccessToken).not.toHaveBeenCalled();
    expectPrintedUntouched();
  });

  it('missing Printed folder asks to choose the folder again', async () => {
    missing.add('printed');
    await printAll();
    expect(progress().archiveError).toMatch(/Choose the Printed folder/);
    expect(st().driveNeedsReauth).toBe(false);
    expect(patches()).toHaveLength(0);
    expectPrintedUntouched();
  });

  it('network failure keeps the archive pending and a later retry completes it', async () => {
    patchFault = () => 'drop-before';
    await printAll();
    expect(progress().archiveError).toMatch(/internet connection/);
    expect(st().driveNeedsReauth).toBe(false);
    expect(patches()).toHaveLength(1);
    patchFault = null;
    await st().retryArchive('f1');
    expect(progress().archiveStatus).toBe('ARCHIVED');
    expectPrintedUntouched();
  });

  it('being offline while the token needs renewing is a network failure, not a reconnect', async () => {
    account.cached = '';
    account.offline = true;
    await printAll();
    expect(progress().archiveError).toMatch(/internet connection/);
    expect(progress().archiveNeedsReconnect).toBeFalsy();
  });

  it('records success without a second move when the response was lost', async () => {
    patchFault = () => 'drop-after';
    await printAll();
    expect(progress().archiveStatus).toBe('ARCHIVED');
    expect(patches()).toHaveLength(1);
  });

  it('a retry finds a file that is already in Printed and does not move it again', async () => {
    patchFault = () => 'drop-before';
    await printAll();
    parents.f1 = ['printed'];
    await st().retryArchive('f1');
    expect(progress().archiveStatus).toBe('ARCHIVED');
    expect(patches()).toHaveLength(1);
  });

  it('simultaneous requests share one token renewal and all succeed', async () => {
    expire();
    await Promise.all(['f1', 'f2', 'f3'].map(id => DriveClient.getFileMetadata(id)));
    expect(google.clearCachedAccessToken).toHaveBeenCalledTimes(1);
    expect(google.signInSilently).not.toHaveBeenCalled();
    expect(requests).toHaveLength(6);
  });

  it('never loops when Drive rejects every token', async () => {
    const rejectAll = jest.fn(async () => fail(401, 'authError'));
    globalThis.fetch = rejectAll as unknown as typeof fetch;
    await expect(DriveClient.moveFile('f1', 'incoming', 'printed')).rejects.toMatchObject({kind: 'EXPIRED'});
    expect(rejectAll).toHaveBeenCalledTimes(2);
  });
});

describe('restart', () => {
  it.each(['ARCHIVING', 'PENDING', 'FAILED'] as const)(
    'keeps a %s archive across an app restart and finishes it without printing', async archiveStatus => {
      jest.spyOn(DriveClient, 'getFileMetadata').mockImplementation(async id =>
        ({id, name: id, mimeType: id === 'printed' ? FOLDER : 'text/csv', parents: id === 'printed' ? ['root'] : ['incoming']}));
      const move = jest.spyOn(DriveClient, 'moveFile').mockResolvedValue({id: 'f1', name: 'f1', mimeType: 'text/csv', parents: ['printed']});
      jest.spyOn(DriveClient, 'listCsvFiles').mockResolvedValue([]);
      useAppStore.setState({
        queue: [{identity: 'f1::INVOICE::1', status: 'PRINTED', receipt: receipt('1'), queuedAt: 0}],
        csvProgress: {f1: {driveFileId: 'f1', sourceFolderId: 'incoming', expectedCount: 1, printedCount: 1, archiveStatus,
          ...(archiveStatus === 'FAILED' ? {archiveError: 'x', archiveNeedsReconnect: true} : {})}},
      });
      const saved = JSON.parse(JSON.stringify((useAppStore.persist.getOptions().partialize as any)(st())));
      expect(JSON.stringify(saved)).not.toMatch(/tok-\d/);
      useAppStore.setState({queue: [], csvProgress: {}});
      useAppStore.setState(saved);

      await st().resumePendingArchives();
      if (archiveStatus === 'FAILED') {
        // Stays visible with its Reconnect / Retry actions until the user acts.
        expect(progress()).toMatchObject({archiveStatus: 'FAILED', archiveNeedsReconnect: true});
        await st().retryArchive('f1');
      }
      expect(progress().archiveStatus).toBe('ARCHIVED');
      expect(move).toHaveBeenCalledTimes(1);
      expect(print).not.toHaveBeenCalled();
      expect(st().queue.map(q => q.status)).toEqual(['PRINTED']);
    });
});

it('logs neither tokens nor customer data on failure', async () => {
  jest.spyOn(DriveClient, 'moveFile').mockRejectedValue(new DriveClient.DriveAuthError('x', 'SCOPE'));
  jest.spyOn(DriveClient, 'getFileMetadata').mockImplementation(async id =>
    ({id, name: id, mimeType: id === 'printed' ? FOLDER : 'text/csv', parents: ['incoming']}));
  await printAll();
  expect(logs.join('\n')).toContain('kind: SCOPE');
  expect(logs.join('\n')).not.toMatch(/tok-\d|Acme|Bearer/);
});

describe('sign-out and Clear History', () => {
  const signInAs = async (email: string) => {
    jest.spyOn(GoogleAuthService, 'signIn').mockResolvedValue({user: {id: email, email, name: null, photo: null}, idToken: 'id'});
    jest.spyOn(FirebaseAuthService, 'signInWithGoogleToken').mockResolvedValue(email);
    jest.spyOn(FirebaseAuthService, 'fetchUserProfile').mockResolvedValue(null);
    await st().signIn();
    for (let i = 0; i < 20; i++) await tick();
  };

  it('keeps an archive-pending CSV for its own account and never offers it for printing again', async () => {
    patchFault = () => 'drop-before';
    await printAll();
    await st().signOut();
    expect(st().queue).toEqual([]);
    expect(st().csvProgress).toEqual({});

    // Restart while signed out, then a different account signs in.
    const saved = JSON.parse(JSON.stringify((useAppStore.persist.getOptions().partialize as any)(st())));
    useAppStore.setState({heldRecords: {}});
    useAppStore.setState(saved);
    await signInAs('other@example.com');
    expect(st().queue).toEqual([]);
    expect(st().csvProgress).toEqual({});
    await st().signOut();

    patchFault = null;
    await signInAs('U@Example.com');
    expect(progress()).toMatchObject({archiveStatus: 'FAILED', printedCount: 1});
    expect(st().enqueueReceipt(receipt('1'))).toBe(false);
    await st().retryArchive('f1');
    expect(progress().archiveStatus).toBe('ARCHIVED');
    expectPrintedUntouched();
  });

  it('finishes a move that was running at sign-out, without leaking it to signed-out state', async () => {
    await printAll();
    useAppStore.setState(s => ({csvProgress: {f1: {...s.csvProgress.f1, archiveStatus: 'FAILED'}}}));
    parents.f1 = ['incoming'];
    const moving = st().retryArchive('f1');
    await st().signOut();
    await moving;
    expect(st().csvProgress).toEqual({});
    await signInAs('u@example.com');
    expect(progress()).toMatchObject({driveFileId: 'f1', archiveStatus: 'ARCHIVED'});
    expect(patches()).toHaveLength(2); // first archive + the one move; not repeated after sign-in
    expectPrintedUntouched();
  });

  it('Clear History removes archived history but keeps unfinished CSVs', async () => {
    await printAll(1, 'f2');
    patchFault = () => 'drop-before';
    await printAll(1, 'f1');
    st().prepareCsvForQueue('f3', 'incoming', 2); // partly printed
    st().enqueueReceipt(receipt('1', 'f3'));
    await st().processQueue();

    st().clearHistory();
    expect(Object.keys(st().csvProgress).sort()).toEqual(['f1', 'f3']);
    expect(st().queue.map(q => q.identity).sort()).toEqual(['f1::INVOICE::1', 'f3::INVOICE::1']);
    expect(st().enqueueReceipt(receipt('1', 'f3'))).toBe(false);

    patchFault = null;
    await st().retryArchive('f1');
    st().clearHistory();
    expect(Object.keys(st().csvProgress)).toEqual(['f3']);
  });
});
