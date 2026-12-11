import { getCollectionsDto } from '@api/dto/business.dto';
import { OfferCallDto } from '@api/dto/call.dto';
import {
  ArchiveChatDto,
  BlockUserDto,
  DeleteMessage,
  getBase64FromMediaMessageDto,
  LastMessage,
  LidMappingDto,
  MarkChatUnreadDto,
  NumberBusiness,
  OnWhatsAppDto,
  PrivacySettingDto,
  ReadMessageDto,
  SendPresenceDto,
  UpdateMessageDto,
  WhatsAppNumberDto,
} from '@api/dto/chat.dto';
import {
  AcceptGroupInvite,
  CreateGroupDto,
  GetParticipant,
  GroupDescriptionDto,
  GroupInvite,
  GroupJid,
  GroupPictureDto,
  GroupSendInvite,
  GroupSubjectDto,
  GroupToggleEphemeralDto,
  GroupUpdateParticipantDto,
  GroupUpdateSettingDto,
} from '@api/dto/group.dto';
import { InstanceDto, SetPresenceDto } from '@api/dto/instance.dto';
import { HandleLabelDto, LabelDto } from '@api/dto/label.dto';
import {
  Button,
  ContactMessage,
  KeyType,
  MediaMessage,
  Options,
  SendAudioDto,
  SendButtonsDto,
  SendContactDto,
  SendListDto,
  SendLocationDto,
  SendMediaDto,
  SendPollDto,
  SendPtvDto,
  SendReactionDto,
  SendStatusDto,
  SendStickerDto,
  SendTextDto,
  StatusMessage,
  TypeButton,
} from '@api/dto/sendMessage.dto';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';
import * as s3Service from '@api/integrations/storage/s3/libs/minio.server';
import { ProviderFiles } from '@api/provider/sessions';
import { PrismaRepository, Query } from '@api/repository/repository.service';
import { chatbotController, waMonitor } from '@api/server.module';
import { CacheService } from '@api/services/cache.service';
import { ChannelStartupService } from '@api/services/channel.service';
import { Events, TypeMediaMessage, wa } from '@api/types/wa.types';
import { CacheEngine } from '@cache/cacheengine';
import { redisClient } from '@cache/rediscache.client';
import {
  AudioConverter,
  CacheConf,
  Chatwoot,
  ConfigService,
  configService,
  ConfigSessionPhone,
  Database,
  EventQueueConf,
  Log,
  Openai,
  ProviderSession,
  QrCode,
  Reconnect,
  S3,
  Watchdog,
} from '@config/env.config';
import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  InternalServerErrorWithReasonException,
  NotFoundException,
} from '@exceptions';
import ffmpegPath from '@ffmpeg-installer/ffmpeg';
import { Boom } from '@hapi/boom';
import { createId as cuid } from '@paralleldrive/cuid2';
import { Instance, Message, Prisma } from '@prisma/client';
import { createJid } from '@utils/createJid';
import { fetchLatestWaWebVersion } from '@utils/fetchLatestWaWebVersion';
import { makeProxyAgent, makeProxyAgentUndici } from '@utils/makeProxyAgent';
import { getOnWhatsappCache, saveOnWhatsappCache } from '@utils/onWhatsappCache';
import { sentStatusAdvances, sentStatusesBelow, status } from '@utils/renderStatus';
import { safeFetchMedia, SafeFetchMediaResult, UnsafeMediaUrlError } from '@utils/safeFetchMedia';
import { sendTelemetry } from '@utils/sendTelemetry';
import { stripNul } from '@utils/strip-nul';
import useMultiFileAuthStatePrisma from '@utils/use-multi-file-auth-state-prisma';
import { AuthStateProvider } from '@utils/use-multi-file-auth-state-provider-files';
import { useMultiFileAuthStateRedisDb } from '@utils/use-multi-file-auth-state-redis-db';
import { withoutMessageSecrets } from '@utils/without-message-secrets';
import axios from 'axios';
import makeWASocket, {
  AnyMessageContent,
  AuthenticationCreds,
  BinaryNode,
  BufferedEventData,
  BufferJSON,
  CacheStore,
  CatalogCollection,
  Chat,
  ConnectionState,
  Contact,
  decryptPollVote,
  delay,
  DisconnectReason,
  downloadContentFromMessage,
  downloadMediaMessage,
  generateWAMessageFromContent,
  getAggregateVotesInPollMessage,
  GetCatalogOptions,
  getContentType,
  getDevice,
  GroupMetadata,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  MessageUpsertType,
  MessageUserReceiptUpdate,
  MiscMessageGenerationOptions,
  normalizeMessageContent,
  ParticipantAction,
  prepareWAMessageMedia,
  Product,
  proto,
  UserFacingSocketConfig,
  WABrowserDescription,
  WAMediaUpload,
  WAMessage,
  WAMessageKey,
  WAPresence,
  WASocket,
} from 'baileys';
import { Label } from 'baileys/lib/Types/Label';
import { LabelAssociation } from 'baileys/lib/Types/LabelAssociation';
import { spawn } from 'child_process';
import { isArray, isBase64, isURL } from 'class-validator';
import { createHash } from 'crypto';
import EventEmitter2 from 'eventemitter2';
import ffmpeg from 'fluent-ffmpeg';
import FormData from 'form-data';
import Long from 'long';
import mimeTypes from 'mime-types';
import NodeCache from 'node-cache';
import cron from 'node-cron';
import { release } from 'os';
import { join } from 'path';
import P from 'pino';
import qrcode, { QRCodeToDataURLOptions } from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import sharp from 'sharp';
import { PassThrough, Readable } from 'stream';
import { v4 } from 'uuid';

import { BaileysEventQueue, EventMap, HistoryPart, QueueItemContext } from './baileys-event-queue';
import { BaileysMessageProcessor } from './baileysMessage.processor';
import { chooseBrowserIdentity, CREDS_IDENTITY_KEY, DESKTOP_IDENTITY } from './browser.identity';
import { ConnectionHealth, ConnectionHealthReport, LiveState } from './connection-health';
import { ConnectionWatchdog, WATCHDOG_CHECK_INTERVAL_MS, WatchdogReport } from './connection-watchdog';
import {
  bestNamesByJid,
  cleanChatName,
  cleanContactName,
  fallbackContactName,
  PickedContactName,
  shouldReplaceContactName,
} from './contact-names';
import { groupQueryFailureOf } from './group-query-error';
import { insertUnlessStored } from './message-insert';
import { alternateChatQuery, fullKeyQuery, hasChat, idOnlyQuery } from './message-lookup';
import { pairingRefusalOf } from './pairing-refusal';
import { PendingMessageUpdates } from './pending-message-updates';
import { decideOnClose, nextConflictCount, reconnectDelayMs, STABLE_CONNECTION_MS } from './reconnect.policy';
import { useVoiceCallsBaileys } from './voiceCalls/useVoiceCallsBaileys';

export interface ExtendedIMessageKey extends proto.IMessageKey {
  remoteJidAlt?: string;
  participantAlt?: string;
  server_id?: string;
  isViewOnce?: boolean;
}

const groupMetadataCache = new CacheService(new CacheEngine(configService, 'groups').getEngine());

/** Chat state synced from WhatsApp app state / history (see #1). Only the fields an update carries are set. */
type ChatState = { archived?: boolean; pinned?: boolean; muteEndTime?: number | null; markedAsUnread?: boolean };

/** Baileys websocket call events forwarded as Events.CALL. */
const CALL_EVENTS = ['CB:call', 'CB:ack,class:call'] as const;

/**
 * Top-level <status> stanza (contacts' status updates, see #51). Baileys has no handler for it, so it is never acked
 * and about 50 min later the server closes the stream (`stream:error` naming `ack class=status`) and redelivers it on
 * reconnect, forever. We ack it ourselves (plain ack, no error code: a NACK keeps it pending server-side).
 */
const STATUS_STANZA_EVENT = 'CB:status';

/** The server's ack of a message we sent, with or without an error code. */
const MESSAGE_ACK_EVENT = 'CB:ack,class:message';

/** Baileys pings the server at this interval, and ends a socket that received nothing for it plus 5 s. */
const KEEP_ALIVE_INTERVAL_MS = 30_000;

/**
 * Whether an inbound edit comes from the author of the stored message it targets (see #25). The lookup already
 * matched the chat and fromMe, which settles 1:1 chats and our own edits. In groups, the sender (participant, in LID
 * or PN form) must be one of the original's participant forms.
 */
export function isSameAuthor(originalKey: ExtendedIMessageKey, edit: proto.IWebMessageInfo): boolean {
  const editKey = (edit?.key ?? {}) as ExtendedIMessageKey;

  if (!!originalKey?.fromMe !== !!editKey.fromMe) {
    return false;
  }
  if (editKey.fromMe || !isJidGroup(editKey.remoteJid)) {
    return true;
  }

  const forms = (...jids: (string | null | undefined)[]) =>
    new Set(jids.filter(Boolean).map((jid) => jidNormalizedUser(jid)));
  const authors = forms(originalKey?.participant, originalKey?.participantAlt);
  const senders = forms(editKey.participant, editKey.participantAlt, edit?.participant);

  return [...senders].some((jid) => authors.has(jid));
}

export const LID_MAPPING_MAX_ENTRIES = 200;

/**
 * Normalises a JID given to POST /chat/lidMapping (see #12): adds the domain when only digits are given and strips
 * device suffixes (`123:4@lid` -> `123@lid`). Returns null when the value isn't a JID of the expected kind.
 */
export function normalizeLidMappingJid(value: string, kind: 'lid' | 'pn'): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null;
  }

  const trimmed = value.trim();
  const jid = trimmed.includes('@')
    ? trimmed
    : `${trimmed.replace(/\D/g, '')}@${kind === 'lid' ? 'lid' : 's.whatsapp.net'}`;
  const normalized = jidNormalizedUser(jid);
  if (!normalized || normalized.startsWith('@')) {
    return null;
  }

  return (kind === 'lid' ? isLidUser(normalized) : isPnUser(normalized)) ? normalized : null;
}

// Adicione a função getVideoDuration no início do arquivo
async function getVideoDuration(input: Buffer | string | Readable): Promise<number> {
  const MediaInfoFactory = (await import('mediainfo.js')).default;
  const mediainfo = await MediaInfoFactory({ format: 'JSON' });

  let fileSize: number;
  let readChunk: (size: number, offset: number) => Promise<Buffer>;

  if (Buffer.isBuffer(input)) {
    fileSize = input.length;
    readChunk = async (size: number, offset: number): Promise<Buffer> => {
      return input.slice(offset, offset + size);
    };
  } else if (typeof input === 'string') {
    const fs = await import('fs');
    const stat = await fs.promises.stat(input);
    fileSize = stat.size;
    const fd = await fs.promises.open(input, 'r');

    readChunk = async (size: number, offset: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(size);
      await fd.read(buffer, 0, size, offset);
      return buffer;
    };

    try {
      const result = await mediainfo.analyzeData(() => fileSize, readChunk);
      const jsonResult = JSON.parse(result);

      const generalTrack = jsonResult.media.track.find((t: any) => t['@type'] === 'General');
      const duration = generalTrack.Duration;

      return Math.round(parseFloat(duration));
    } finally {
      await fd.close();
    }
  } else if (input instanceof Readable) {
    const chunks: Buffer[] = [];
    for await (const chunk of input) {
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    fileSize = data.length;

    readChunk = async (size: number, offset: number): Promise<Buffer> => {
      return data.slice(offset, offset + size);
    };
  } else {
    throw new Error('Tipo de entrada não suportado');
  }

  const result = await mediainfo.analyzeData(() => fileSize, readChunk);
  const jsonResult = JSON.parse(result);

  const generalTrack = jsonResult.media.track.find((t: any) => t['@type'] === 'General');
  const duration = generalTrack.Duration;

  return Math.round(parseFloat(duration));
}

export class BaileysStartupService extends ChannelStartupService {
  private messageProcessor = new BaileysMessageProcessor();

  constructor(
    public readonly configService: ConfigService,
    public readonly eventEmitter: EventEmitter2,
    public readonly prismaRepository: PrismaRepository,
    public readonly cache: CacheService,
    public readonly chatwootCache: CacheService,
    public readonly baileysCache: CacheService,
    private readonly providerFiles: ProviderFiles,
  ) {
    super(configService, eventEmitter, prismaRepository, chatwootCache);
    this.instance.qrcode = { count: 0 };
    this.messageProcessor.mount({
      onMessageReceive: this.messageHandle['messages.upsert'].bind(this), // Bind the method to the current context
    });

    this.authStateProvider = new AuthStateProvider(this.providerFiles);
  }

  private authStateProvider: AuthStateProvider;
  private readonly msgRetryCounterCache: CacheStore = new NodeCache();
  private readonly userDevicesCache: CacheStore = new NodeCache({ stdTTL: 300000, useClones: false });
  private endSession = false;
  private logBaileys = this.configService.get<Log>('LOG').BAILEYS;
  private eventQueueInstance?: BaileysEventQueue;

  /**
   * Socket lifecycle guards (see #4).
   * - clientGeneration increases every time the current socket is torn down or replaced. Event handlers capture the
   *   generation of the socket they were attached to and ignore events once it is no longer current, so a late
   *   `close` from a replaced socket can never trigger another reconnect.
   * - clientEventsUnsubscribe detaches the current socket's ev.process handler.
   * - clientCreation serialises socket creation: concurrent callers share the in-flight creation instead of
   *   building a second socket on the same credentials.
   */
  private clientGeneration = 0;
  private clientEventsUnsubscribe?: () => void;
  private clientCreation: Promise<WASocket> | null = null;
  private voiceCallsSocket?: Promise<{ disconnect: () => unknown }>;

  private reconnectAttempts = 0;
  /** Consecutive 440 (connectionReplaced) closes; reset like reconnectAttempts (see #56). */
  private conflictCloses = 0;
  private reconnectTimer?: NodeJS.Timeout;
  /** When reconnectTimer fires (epoch ms). */
  private reconnectAt?: number;
  private stableConnectionTimer?: NodeJS.Timeout;

  /** Socket, reconnect, inbound and ack facts of this instance, kept in memory for connectionHealth() (see #68). */
  private readonly health = new ConnectionHealth({ keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS });

  /** Rebuilds this instance's socket when it reads 'open' but does not work (see #69). */
  private readonly watchdog = new ConnectionWatchdog({
    mode: this.configService.get<Watchdog>('WATCHDOG').MODE,
    maxRebuilds: this.configService.get<Watchdog>('WATCHDOG').MAX_REBUILDS,
  });
  private watchdogTimer?: NodeJS.Timeout;

  // Cache TTL constants (in seconds)
  private readonly MESSAGE_CACHE_TTL_SECONDS = 5 * 60; // 5 minutes - avoid duplicate message processing
  private readonly UPDATE_CACHE_TTL_SECONDS = 30 * 60; // 30 minutes - avoid duplicate status updates

  /** Updates of sent messages that arrived before the message's row was stored (see #67). */
  private readonly pendingMessageUpdates = new PendingMessageUpdates<{
    update: Partial<WAMessage>;
    key: WAMessageKey;
  }>();

  public stateConnection: wa.StateConnection = { state: 'close' };

  public phoneNumber: string;

  public get connectionStatus() {
    return this.stateConnection;
  }

  /**
   * Per-instance event queue (see #50), created on first use because the instance id is only known after
   * setInstance(). Persists to Redis when CACHE_REDIS_ENABLED and EVENT_QUEUE_PERSIST are on.
   */
  private get eventQueue(): BaileysEventQueue {
    if (!this.eventQueueInstance) {
      const cache = this.configService.get<CacheConf>('CACHE');
      const conf = this.configService.get<EventQueueConf>('EVENT_QUEUE');
      const persist = !!cache?.REDIS?.ENABLED && conf.PERSIST;

      this.eventQueueInstance = new BaileysEventQueue({
        instanceId: this.instanceId,
        logger: this.logger,
        redis: persist ? redisClient.getConnection() : null,
        prefix: cache?.REDIS?.PREFIX_KEY || 'evolution-cache',
        itemTimeoutMs: conf.ITEM_TIMEOUT_MS,
        maxEntryBytes: conf.MAX_ENTRY_BYTES,
        maxLength: conf.MAX_LENGTH,
      });
    }

    return this.eventQueueInstance;
  }

  /** Lag of this instance's event queue, so consumers can alert on a stalled instance that still reads 'open'. */
  public eventQueueHealth() {
    return this.eventQueue.health();
  }

  /**
   * Health facts and a verdict for GET /instance/connectionState (see #68). Built from memory only: no database or
   * Redis I/O, so it is safe to poll.
   */
  public connectionHealth(): ConnectionHealthReport & { watchdog: WatchdogReport } {
    return { ...this.health.report(this.liveState()), watchdog: this.watchdog.report() };
  }

  /** The state the health tracker does not own, read now. */
  private liveState(): LiveState {
    return {
      state: this.stateConnection?.state,
      wsOpen: this.client?.ws?.isOpen === true,
      attempt: this.reconnectAttempts,
      nextRetryAt: this.reconnectTimer ? (this.reconnectAt ?? null) : null,
      queueRunningAgeMs: this.eventQueue.health().runningAgeMs,
      queueItemTimeoutMs: this.configService.get<EventQueueConf>('EVENT_QUEUE').ITEM_TIMEOUT_MS,
    };
  }

  /** Starts this instance's watchdog checks, once (see #69). */
  private startWatchdog() {
    if (this.watchdog.mode === 'off' || this.watchdogTimer) {
      return;
    }

    this.watchdogTimer = setInterval(() => {
      this.watchdogCheck().catch((error) => this.logger.warn(`Watchdog check failed: ${error?.message ?? error}`));
    }, WATCHDOG_CHECK_INTERVAL_MS);
    // Never keeps the process alive on its own.
    this.watchdogTimer.unref?.();
  }

  /** Stops the watchdog checks (logout, instance removal). The next socket starts them again. */
  public stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
  }

  /**
   * One watchdog check (see #69). A rebuild goes through the same path as a scheduled reconnect (openSocket):
   * createClient() ends the socket it replaces with its handlers detached, and the new socket resumes the stored
   * session. Never a logout, never session cleanup.
   */
  private async watchdogCheck() {
    const decision = this.watchdog.check({
      state: this.stateConnection?.state,
      // A pairing, a scheduled reconnect or a socket being created owns the socket: leave it alone.
      busy: !!this.reconnectTimer || !!this.clientCreation || !this.instance?.authState?.state?.creds?.account,
      reasons: this.health.stallReasons(this.liveState()),
    });

    if (decision.action === 'report') {
      this.logger.warn(
        `Watchdog (report mode): would rebuild the socket (reason ${decision.reason}); WATCHDOG_MODE=on to act`,
      );
      return;
    }

    if (decision.action === 'give-up') {
      this.logger.warn(
        `Watchdog: ${decision.rebuilds} rebuild(s) did not produce a healthy socket, stopped rebuilding ` +
          `(reason ${decision.reason}); a connect or restart through the API resumes it`,
      );
      return;
    }

    if (decision.action !== 'rebuild') {
      return;
    }

    this.logger.warn(
      `Watchdog: socket reads open but does not work (reason ${decision.reason}), rebuilding it ` +
        `(attempt ${decision.attempt})`,
    );

    try {
      await this.openSocket(this.phoneNumber);
    } catch (error) {
      // The old socket is already gone and no new one was made, so no close event will follow: hand over to the
      // reconnect loop, as a failed scheduled reconnect does.
      this.logger.error(`Watchdog rebuild failed: ${error?.message ?? error}`);
      this.scheduleReconnect(undefined);
      if (this.reconnectTimer) {
        await this.reportReconnecting(undefined);
      }
    } finally {
      this.watchdog.rebuildFinished();
    }
  }

  /** Drops the persisted events (logout, instance delete): they must not be replayed for a new session. */
  public async clearEventQueue() {
    await this.eventQueue.clear();
  }

  /**
   * Stops what runs or is held for this instance outside a socket: the reconnect loop, the watchdog and the held
   * message updates. Called on logout and on instance removal, so a new timer or buffer is stopped in one place.
   */
  public stopBackgroundWork() {
    this.stopReconnecting();
    this.stopWatchdog();
    this.pendingMessageUpdates.clear();
  }

  public async logoutInstance() {
    this.stopBackgroundWork();
    this.messageProcessor.onDestroy();
    await this.client?.logout('Log out instance: ' + this.instanceName);

    this.client?.ws?.close();

    const db = this.configService.get<Database>('DATABASE');
    const cache = this.configService.get<CacheConf>('CACHE');
    const provider = this.configService.get<ProviderSession>('PROVIDER');

    if (provider?.ENABLED) {
      const authState = await this.authStateProvider.authStateProvider(this.instance.id);

      await authState.removeCreds();
    }

    if (cache?.REDIS.ENABLED && cache?.REDIS.SAVE_INSTANCES) {
      const authState = await useMultiFileAuthStateRedisDb(this.instance.id, this.cache);

      await authState.removeCreds();
    }

    if (db.SAVE_DATA.INSTANCE) {
      const authState = await useMultiFileAuthStatePrisma(this.instance.id, this.cache);

      await authState.removeCreds();
    }

    const sessionExists = await this.prismaRepository.session.findFirst({ where: { sessionId: this.instanceId } });
    if (sessionExists) {
      await this.prismaRepository.session.delete({ where: { sessionId: this.instanceId } });
    }

    await this.clearEventQueue();
  }

  public async getProfileName() {
    let profileName = this.client.user?.name ?? this.client.user?.verifiedName;
    if (!profileName) {
      const data = await this.prismaRepository.session.findUnique({ where: { sessionId: this.instanceId } });

      if (data) {
        const creds = JSON.parse(JSON.stringify(data.creds), BufferJSON.reviver);
        profileName = creds.me?.name || creds.me?.verifiedName;
      }
    }

    return profileName;
  }

  public async getProfileStatus() {
    const status = await this.client.fetchStatus(this.instance.wuid);

    return status[0]?.status;
  }

  public get profilePictureUrl() {
    return this.instance.profilePictureUrl;
  }

  public get qrCode(): wa.QrCode {
    return {
      pairingCode: this.instance.qrcode?.pairingCode,
      pairingCodeError: this.instance.qrcode?.pairingCodeError ?? null,
      code: this.instance.qrcode?.code,
      base64: this.instance.qrcode?.base64,
      count: this.instance.qrcode?.count,
    };
  }

  private async connectionUpdate(
    { qr, connection, lastDisconnect }: Partial<ConnectionState>,
    generation = this.clientGeneration,
  ) {
    if (generation !== this.clientGeneration) {
      // Event from a socket that has already been replaced or torn down.
      return;
    }

    if (qr) {
      // The count spans the whole pairing across our own retries (see #56); connectToWhatsapp and 'open' reset it.
      if (this.instance.qrcode.count >= this.configService.get<QrCode>('QRCODE').LIMIT) {
        // endSession makes eventHandler drop every later event of this socket, including the close that the logout
        // in 'no.connection' produces, so the pairing is stopped here rather than in the close branch.
        this.endSession = true;
        await this.stopUnscannedPairing(DisconnectReason.timedOut, {
          error: new Boom('QR code limit reached', { statusCode: DisconnectReason.timedOut }),
          date: new Date(),
        });

        return this.eventEmitter.emit('no.connection', this.instance.name);
      }

      this.instance.qrcode.count++;

      const color = this.configService.get<QrCode>('QRCODE').COLOR;

      const optsQrcode: QRCodeToDataURLOptions = {
        margin: 3,
        scale: 4,
        errorCorrectionLevel: 'H',
        color: { light: '#ffffff', dark: color },
      };

      if (this.phoneNumber) {
        await delay(1000);
        // Since Baileys 7.2.0 this throws when WhatsApp refuses the request (e.g. rate-overlimit). Send the QR code
        // without a pairing code rather than skip it.
        // The refusal is kept on the QR object (pairingCodeError) so GET /instance/connect can say why there is no code.
        try {
          this.instance.qrcode.pairingCode = await this.client.requestPairingCode(this.phoneNumber);
          this.instance.qrcode.pairingCodeError = null;
        } catch (error) {
          const refusal = pairingRefusalOf(error);
          this.logger.warn(
            `Pairing code request refused: ${refusal.reason}${refusal.code ? ` (${refusal.code})` : ''} — ${error?.message ?? error}`,
          );
          this.instance.qrcode.pairingCode = null;
          this.instance.qrcode.pairingCodeError = refusal;
        }
      } else {
        this.instance.qrcode.pairingCode = null;
        this.instance.qrcode.pairingCodeError = null;
      }

      qrcode.toDataURL(qr, optsQrcode, (error, base64) => {
        if (error) {
          this.logger.error('Qrcode generate failed:' + error.toString());
          return;
        }

        this.instance.qrcode.base64 = base64;
        this.instance.qrcode.code = qr;

        this.sendDataWebhook(Events.QRCODE_UPDATED, {
          qrcode: { instance: this.instance.name, pairingCode: this.instance.qrcode.pairingCode, code: qr, base64 },
        });

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
          this.chatwootService.eventWhatsapp(
            Events.QRCODE_UPDATED,
            { instanceName: this.instance.name, instanceId: this.instanceId },
            {
              qrcode: { instance: this.instance.name, pairingCode: this.instance.qrcode.pairingCode, code: qr, base64 },
            },
          );
        }
      });

      qrcodeTerminal.generate(qr, { small: true }, (qrcode) =>
        this.logger.log(
          `\n{ instance: ${this.instance.name} pairingCode: ${this.instance.qrcode.pairingCode}, qrcodeCount: ${this.instance.qrcode.count} }\n` +
            qrcode,
        ),
      );

      await this.prismaRepository.instance.update({
        where: { id: this.instanceId },
        data: { connectionStatus: 'connecting' },
      });
    }

    if (connection) {
      this.stateConnection = {
        state: connection,
        statusReason: (lastDisconnect?.error as Boom)?.output?.statusCode ?? 200,
      };
    }

    if (connection === 'close') {
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
      this.health.socketClosed(statusCode);
      this.clearStableConnectionTimer();
      this.conflictCloses = nextConflictCount(this.conflictCloses, statusCode);

      const decision = decideOnClose({
        statusCode,
        paired: !!this.instance.authState?.state?.creds?.account,
        qrCount: this.instance.qrcode?.count ?? 0,
        qrLimit: this.configService.get<QrCode>('QRCODE').LIMIT,
        conflictCount: this.conflictCloses,
        conflictLimit: this.configService.get<Reconnect>('RECONNECT').CONFLICT_LIMIT,
      });

      if (decision.action === 'retry') {
        if (generation !== this.clientGeneration) {
          return;
        }
        this.scheduleReconnect(statusCode, lastDisconnect);
        if (this.reconnectTimer) {
          await this.reportReconnecting(statusCode, lastDisconnect);
        }
      } else if (decision.action === 'stop-keep-session') {
        // Another client holds these credentials (see #56). Stop fighting it, but keep the session: once the other
        // client is gone, GET /instance/connect or a restart resumes without a new QR scan. No logout.instance here,
        // its cleanup deletes the session.
        this.logger.warn(
          `Connection replaced ${this.conflictCloses} times in a row (440), stopped retrying; ` +
            'another client is using this session',
        );
        this.stopReconnecting();
        await this.markClosed(statusCode, lastDisconnect);

        this.sendDataWebhook(Events.CONNECTION_UPDATE, { instance: this.instance.name, ...this.stateConnection });
      } else if (decision.reason === 'qr-limit') {
        // The pairing socket closed (428/408) after the last allowed QR code was shown.
        await this.stopUnscannedPairing(statusCode, lastDisconnect);
      } else {
        this.stopReconnecting();
        await this.markClosed(statusCode, lastDisconnect);

        this.eventEmitter.emit('logout.instance', this.instance.name, 'inner');
        this.client?.ws?.close();
        this.client.end(new Error('Close connection'));

        this.sendDataWebhook(Events.CONNECTION_UPDATE, { instance: this.instance.name, ...this.stateConnection });
      }
    }

    if (connection === 'open') {
      this.health.socketOpened();
      this.startStableConnectionTimer(generation);
      // A pairing that reached 'open' is over: the next one starts a fresh QR count.
      this.instance.qrcode.count = 0;
      this.instance.wuid = this.client.user.id.replace(/:\d+/, '');
      try {
        const profilePic = await this.profilePicture(this.instance.wuid);
        this.instance.profilePictureUrl = profilePic.profilePictureUrl;
      } catch {
        this.instance.profilePictureUrl = null;
      }
      const formattedWuid = this.instance.wuid.split('@')[0].padEnd(30, ' ');
      const formattedName = this.instance.name;
      this.logger.info(
        `
        ┌──────────────────────────────┐
        │    CONNECTED TO WHATSAPP     │
        └──────────────────────────────┘`.replace(/^ +/gm, '  '),
      );
      this.logger.info(
        `
        wuid: ${formattedWuid}
        name: ${formattedName}
      `,
      );

      await this.prismaRepository.instance.update({
        where: { id: this.instanceId },
        data: {
          ownerJid: this.instance.wuid,
          profileName: (await this.getProfileName()) as string,
          profilePicUrl: this.instance.profilePictureUrl,
          connectionStatus: 'open',
          // Don't leave the last close's code on an open row (see #56); disconnectionAt stays as history.
          disconnectionReasonCode: null,
        },
      });

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
        this.chatwootService.eventWhatsapp(
          Events.CONNECTION_UPDATE,
          { instanceName: this.instance.name, instanceId: this.instanceId },
          { instance: this.instance.name, status: 'open' },
        );
        this.syncChatwootLostMessages();
      }

      this.sendDataWebhook(Events.CONNECTION_UPDATE, {
        instance: this.instance.name,
        wuid: this.instance.wuid,
        profileName: await this.getProfileName(),
        profilePictureUrl: this.instance.profilePictureUrl,
        ...this.stateConnection,
      });
    }

    if (connection === 'connecting') {
      this.sendDataWebhook(Events.CONNECTION_UPDATE, { instance: this.instance.name, ...this.stateConnection });
    }
  }

  /**
   * Ends an unscanned pairing once QRCODE_LIMIT codes were shown in it (see #56). Like a non-retried close: the row
   * ends 'close' with the close code, so it is not auto-connected at boot and pairing starts again only from
   * GET /instance/connect. logout.instance only drops the unlinked pairing creds: a later connect makes new ones.
   */
  private async stopUnscannedPairing(
    statusCode: number | undefined,
    lastDisconnect: ConnectionState['lastDisconnect'],
  ) {
    this.logger.warn(
      `QR code limit (${this.configService.get<QrCode>('QRCODE').LIMIT}) reached without a scan, stopped retrying; ` +
        'call GET /instance/connect to pair again',
    );
    this.stopReconnecting();
    this.stateConnection = { state: 'close', statusReason: statusCode };

    await this.notifyQrLimitReached();
    await this.markClosed(statusCode, lastDisconnect);

    this.eventEmitter.emit('logout.instance', this.instance.name, 'inner');
    this.sendDataWebhook(Events.CONNECTION_UPDATE, { instance: this.instance.name, ...this.stateConnection });
  }

  /** QRCODE_LIMIT codes were shown without a scan: tell webhook and Chatwoot consumers the pairing was refused. */
  private async notifyQrLimitReached() {
    this.sendDataWebhook(Events.QRCODE_UPDATED, {
      message: 'QR code limit reached, please login again',
      statusCode: DisconnectReason.badSession,
    });

    if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
      this.chatwootService.eventWhatsapp(
        Events.QRCODE_UPDATED,
        { instanceName: this.instance.name, instanceId: this.instanceId },
        { message: 'QR code limit reached, please login again', statusCode: DisconnectReason.badSession },
      );
    }

    this.sendDataWebhook(Events.CONNECTION_UPDATE, {
      instance: this.instance.name,
      state: 'refused',
      statusReason: DisconnectReason.connectionClosed,
      wuid: this.instance.wuid,
      profileName: await this.getProfileName(),
      profilePictureUrl: this.instance.profilePictureUrl,
    });
  }

  /**
   * Loads a stored message by id alone. An id is unique only within a chat and direction, so this can return
   * another chat's message when ids collide; the query is ordered so it at least returns the same row every time.
   * Use getMessageByFullKey when the caller knows the chat. Baileys' getMessage callback stays on this path
   * because it may pass the PN JID for a row stored under the LID (#86).
   */
  private async getMessage(key: proto.IMessageKey, full = false) {
    try {
      const webMessageInfo = (await this.prismaRepository.$queryRaw(
        idOnlyQuery(this.instanceId, key),
      )) as proto.IWebMessageInfo[];

      if (full) {
        return webMessageInfo[0];
      }
      if (webMessageInfo[0].message?.pollCreationMessage) {
        const messageSecretBase64 = webMessageInfo[0].message?.messageContextInfo?.messageSecret;

        if (typeof messageSecretBase64 === 'string') {
          const messageSecret = Buffer.from(messageSecretBase64, 'base64');

          const msg = {
            messageContextInfo: { messageSecret },
            pollCreationMessage: webMessageInfo[0].message?.pollCreationMessage,
          };

          return msg;
        }
      }

      return webMessageInfo[0].message;
    } catch {
      return { conversation: '' };
    }
  }

  /**
   * Loads a stored message by its full key: the same chat (remoteJid, or its LID/PN alternate), id and direction
   * (a missing fromMe counts as received). Returns null when no such message is stored; never falls back to a
   * lookup by id alone, which could return another chat's message (#86).
   */
  private async getMessageByFullKey(key: ExtendedIMessageKey): Promise<Message | null> {
    if (!hasChat(key) || typeof key?.id !== 'string' || !key.id) {
      return null;
    }

    const exact = (await this.prismaRepository.$queryRaw(fullKeyQuery(this.instanceId, key))) as Message[];
    if (exact[0]) {
      return exact[0];
    }

    const alternate = (await this.prismaRepository.$queryRaw(alternateChatQuery(this.instanceId, key))) as Message[];
    return alternate[0] ?? null;
  }

  /** The stored message for a key: by full key when the key names its chat, otherwise by id alone. */
  private async getMessageForKey(key: ExtendedIMessageKey): Promise<proto.IWebMessageInfo | undefined> {
    if (hasChat(key)) {
      return ((await this.getMessageByFullKey(key)) ?? undefined) as unknown as proto.IWebMessageInfo | undefined;
    }
    return (await this.getMessage(key, true)) as proto.IWebMessageInfo | undefined;
  }

  private async defineAuthState() {
    const db = this.configService.get<Database>('DATABASE');
    const cache = this.configService.get<CacheConf>('CACHE');

    const provider = this.configService.get<ProviderSession>('PROVIDER');

    if (provider?.ENABLED) {
      return await this.authStateProvider.authStateProvider(this.instance.id);
    }

    if (cache?.REDIS.ENABLED && cache?.REDIS.SAVE_INSTANCES) {
      this.logger.info('Redis enabled');
      return await useMultiFileAuthStateRedisDb(this.instance.id, this.cache);
    }

    if (db.SAVE_DATA.INSTANCE) {
      return await useMultiFileAuthStatePrisma(this.instance.id, this.cache);
    }
  }

  /**
   * Tears down the current socket so it can never act on this instance again: its event handlers are detached
   * BEFORE it is ended, so the `close` that `end()` emits cannot reach connectionUpdate and trigger a reconnect.
   */
  private teardownClient() {
    const previous = this.client;

    this.clientGeneration++;
    this.clientEventsUnsubscribe?.();
    this.clientEventsUnsubscribe = undefined;

    const voiceCallsSocket = this.voiceCallsSocket;
    this.voiceCallsSocket = undefined;
    voiceCallsSocket
      ?.then((socket) => socket?.disconnect())
      .catch((error) => this.logger.warn(`Failed to disconnect Wavoip socket: ${error?.message ?? error}`));

    if (!previous) {
      return;
    }

    try {
      CALL_EVENTS.forEach((event) => previous.ws?.removeAllListeners(event));
      previous.ws?.removeAllListeners(STATUS_STANZA_EVENT);
    } catch {
      // ignore
    }

    // .then() turns a synchronous throw from end() into a rejection, so one handler covers both.
    Promise.resolve()
      .then(() => previous.end(undefined))
      .catch((error) => this.logger.warn(`Error ending replaced socket: ${error?.message ?? error}`));
  }

  /**
   * Serialises socket creation per instance. While a creation is in flight, every caller (reconnect after a close,
   * GET /instance/connect, restart, reloadConnection) awaits the same promise instead of creating a second socket.
   */
  private createClientSerialised(create: () => Promise<WASocket>): Promise<WASocket> {
    if (this.clientCreation) {
      this.logger.verbose('Socket creation already in progress, reusing it');
      return this.clientCreation;
    }

    const creation = create().finally(() => {
      if (this.clientCreation === creation) {
        this.clientCreation = null;
      }
    });
    this.clientCreation = creation;

    return creation;
  }

  private async createClient(number?: string): Promise<WASocket> {
    // Never leave the previous socket alive on the same credentials: two sockets on one set of creds replace each
    // other with 440 (conflict) forever.
    this.teardownClient();

    this.instance.authState = await this.defineAuthState();

    const session = this.configService.get<ConfigSessionPhone>('CONFIG_SESSION_PHONE');

    const pairingCode = Boolean(number || this.phoneNumber);

    if (pairingCode) {
      this.phoneNumber = number;

      this.logger.info(`Phone number: ${number}`);
    }

    const creds = this.instance.authState.state.creds as AuthenticationCreds & Record<string, unknown>;
    const paired = Boolean(creds?.me?.id);
    const identity = chooseBrowserIdentity({
      paired,
      storedIdentity: creds?.[CREDS_IDENTITY_KEY],
      syncFullHistory: this.localSettings.syncFullHistory === true,
      pairingCode,
      configuredClient: session.CLIENT,
      configuredName: session.NAME,
      osRelease: release(),
    });

    if (!paired && creds) {
      // Remembered with the creds once pairing saves them, so later logins keep the identity this device paired with.
      if (identity.desktop) {
        creds[CREDS_IDENTITY_KEY] = DESKTOP_IDENTITY;
      } else {
        delete creds[CREDS_IDENTITY_KEY];
      }
    }

    const browserOptions: { browser?: WABrowserDescription } = identity.browser ? { browser: identity.browser } : {};

    if (identity.browser) {
      this.logger.info(`Browser: ${identity.browser}${identity.desktop ? ' (Desktop identity for full history)' : ''}`);
    }

    const baileysVersion = await fetchLatestWaWebVersion({});
    const version = baileysVersion.version;
    const log = `Baileys version: ${version.join('.')}`;

    this.logger.info(log);

    this.logger.info(`Group Ignore: ${this.localSettings.groupsIgnore}`);

    let options;

    if (this.localProxy?.enabled) {
      this.logger.info('Proxy enabled: ' + this.localProxy?.host);

      if (this.localProxy?.host?.includes('proxyscrape')) {
        try {
          // Tenant-configured URL: fetched through the SSRF guard.
          const { buffer } = await safeFetchMedia(this.localProxy?.host, { maxContentLength: 1024 * 1024 });
          const text = buffer.toString();
          const proxyUrls = text.split('\r\n');
          const rand = Math.floor(Math.random() * Math.floor(proxyUrls.length));
          const proxyUrl = 'http://' + proxyUrls[rand];
          options = { agent: makeProxyAgent(proxyUrl), fetchAgent: makeProxyAgentUndici(proxyUrl) };
        } catch {
          this.localProxy.enabled = false;
        }
      } else {
        options = {
          agent: makeProxyAgent({
            host: this.localProxy.host,
            port: this.localProxy.port,
            protocol: this.localProxy.protocol,
            username: this.localProxy.username,
            password: this.localProxy.password,
          }),
          fetchAgent: makeProxyAgentUndici({
            host: this.localProxy.host,
            port: this.localProxy.port,
            protocol: this.localProxy.protocol,
            username: this.localProxy.username,
            password: this.localProxy.password,
          }),
        };
      }
    }

    const socketConfig: UserFacingSocketConfig = {
      ...options,
      version,
      logger: P({ level: this.logBaileys }),
      printQRInTerminal: false,
      auth: {
        creds: this.instance.authState.state.creds,
        // Outermost, so message secrets skip the cacheable store's in-memory cache too.
        keys: withoutMessageSecrets(
          makeCacheableSignalKeyStore(this.instance.authState.state.keys, P({ level: 'error' }) as any),
        ),
      },
      msgRetryCounterCache: this.msgRetryCounterCache,
      generateHighQualityLinkPreview: true,
      getMessage: async (key) => (await this.getMessage(key)) as Promise<proto.IMessage>,
      ...browserOptions,
      markOnlineOnConnect: this.localSettings.alwaysOnline,
      retryRequestDelayMs: 350,
      maxMsgRetryCount: 4,
      fireInitQueries: true,
      connectTimeoutMs: 30_000,
      keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS,
      qrTimeout: 45_000,
      emitOwnEvents: false,
      shouldIgnoreJid: (jid) => {
        if (this.localSettings.syncFullHistory && isJidGroup(jid)) {
          return false;
        }

        const isGroupJid = this.localSettings.groupsIgnore && isJidGroup(jid);
        const isBroadcast = !this.localSettings.readStatus && isJidBroadcast(jid);
        const isNewsletter = isJidNewsletter(jid);

        return isGroupJid || isBroadcast || isNewsletter;
      },
      syncFullHistory: identity.baileysSyncFullHistory,
      shouldSyncHistoryMessage: (msg: proto.Message.IHistorySyncNotification) => {
        return this.historySyncNotification(msg);
      },
      cachedGroupMetadata: this.getGroupMetadataCache,
      userDevicesCache: this.userDevicesCache,
      transactionOpts: { maxCommitRetries: 10, delayBetweenTriesMs: 3000 },
      patchMessageBeforeSending(message) {
        if (
          message.deviceSentMessage?.message?.listMessage?.listType === proto.Message.ListMessage.ListType.PRODUCT_LIST
        ) {
          message = JSON.parse(JSON.stringify(message));

          message.deviceSentMessage.message.listMessage.listType = proto.Message.ListMessage.ListType.SINGLE_SELECT;
        }

        if (message.listMessage?.listType == proto.Message.ListMessage.ListType.PRODUCT_LIST) {
          message = JSON.parse(JSON.stringify(message));

          message.listMessage.listType = proto.Message.ListMessage.ListType.SINGLE_SELECT;
        }

        return message;
      },
    };

    this.endSession = false;

    const client = makeWASocket(socketConfig);
    const generation = ++this.clientGeneration;
    this.client = client;

    // Report 'connecting' right away: until Baileys' first connection.update arrives the state would otherwise still
    // read 'close', and GET /instance/connect would start yet another socket.
    this.stateConnection = { state: 'connecting', statusReason: 200 };

    if (this.localSettings.wavoipToken && this.localSettings.wavoipToken.length > 0) {
      this.voiceCallsSocket = useVoiceCallsBaileys(this.localSettings.wavoipToken, client, 'connecting');
    }

    // Events persisted by a previous process run first. Issued before eventHandler() attaches, so no live event can
    // be read back as a replayed one; runs once per instance (later sockets share the same in-memory queue).
    this.eventQueue.replay((events, ctx) => this.processEvents(events, null, ctx));

    this.eventHandler(client, generation);
    this.observeHealth(client, generation);
    this.startWatchdog();

    for (const event of CALL_EVENTS) {
      client.ws.on(event, (packet) => {
        if (generation !== this.clientGeneration) return;
        this.logger.verbose({ event, packet });
        this.sendDataWebhook(Events.CALL, { event, packet }, true, ['websocket']);
      });
    }

    // Also sees offline stanzas, so statuses redelivered after a 50-min close are acked on the first reconnect.
    client.ws.on(STATUS_STANZA_EVENT, (node: BinaryNode) => {
      if (generation !== this.clientGeneration) return;
      client.sendMessageAck(node).catch((error) => this.logger.warn(`status ack failed: ${error?.message ?? error}`));
    });

    this.phoneNumber = number;

    return client;
  }

  /**
   * Feeds this socket's frames, acks and sends to the health tracker (see #68).
   *
   * - Baileys emits every decoded frame as 'frame' on `ws`, and the server's ack of a send as 'CB:ack,class:message',
   *   so both are read without patching Baileys.
   * - Nothing in Baileys reports a send, so `sendMessage` and `relayMessage` of this socket are wrapped. Every send of
   *   this service goes through one of the two.
   */
  private observeHealth(client: WASocket, generation: number) {
    this.health.socketCreated();

    client.ws.on('frame', (frame: unknown) => {
      if (generation !== this.clientGeneration) return;
      this.health.frameReceived(frame);
    });

    client.ws.on(MESSAGE_ACK_EVENT, (node: BinaryNode) => {
      if (generation !== this.clientGeneration) return;
      this.health.acked(node?.attrs?.id);
    });

    const { sendMessage, relayMessage } = client;

    client.sendMessage = async (jid, content, options) => {
      const sent = await sendMessage(jid, content, options);
      this.health.sent(sent?.key?.remoteJid ?? jid, sent?.key?.id);
      return sent;
    };

    client.relayMessage = async (jid, message, options) => {
      const messageId = await relayMessage(jid, message, options);
      this.health.sent(jid, messageId);
      return messageId;
    };
  }

  /**
   * Notes the inbound messages and the receipts of a batch as it arrives from the socket, before the event queue: a
   * stalled queue must not make the socket look silent.
   */
  private observeEvents(events: EventMap) {
    try {
      if (events['messages.upsert']?.messages?.some((message) => message?.key && !message.key.fromMe)) {
        this.health.messageReceived();
      }

      for (const item of events['messages.update'] ?? []) {
        if (item?.key?.fromMe && item.update?.status >= proto.WebMessageInfo.Status.SERVER_ACK) {
          this.health.receipted(item.key.id);
        }
      }

      for (const item of events['message-receipt.update'] ?? []) {
        this.health.receipted(item?.key?.id);
      }
    } catch (error) {
      // Bookkeeping only: it must never keep a batch from the queue.
      this.logger.warn(`health tracking failed: ${error?.message ?? error}`);
    }
  }

  /**
   * Public entry point (API connect, boot auto-connect, restart, Chatwoot): starts a fresh reconnect budget and a
   * fresh QR count (see #56). Our own retries go through openSocket and keep both.
   */
  public async connectToWhatsapp(number?: string): Promise<WASocket> {
    this.stopReconnecting();
    this.watchdog.reset();
    this.instance.qrcode.count = 0;
    // A refusal belongs to the request that got it; a new connect asks again.
    this.instance.qrcode.pairingCodeError = null;
    return this.openSocket(number);
  }

  private async openSocket(number?: string): Promise<WASocket> {
    try {
      return await this.createClientSerialised(async () => {
        this.loadChatwoot();
        this.loadSettings();
        this.loadWebhook();
        this.loadProxy();

        // Remontar o messageProcessor para garantir que está funcionando após reconexão
        this.messageProcessor.mount({
          onMessageReceive: this.messageHandle['messages.upsert'].bind(this),
        });

        return await this.createClient(number);
      });
    } catch (error) {
      this.logger.error(error);
      throw new InternalServerErrorException(error?.toString());
    }
  }

  /**
   * Restarts the socket through a single path (POST /instance/restart, see #5): createClient() tears the current
   * socket down with its handlers detached first, so its close can't also trigger a reconnect, and creation is
   * serialised, so concurrent restarts/connects end up with one socket.
   */
  public async restart(): Promise<void> {
    this.logger.info('Restarting socket');
    await this.connectToWhatsapp(this.phoneNumber);
  }

  /** Cancels any scheduled reconnect and resets the attempt counters (logout, delete, manual connect). */
  public stopReconnecting() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.reconnectAt = undefined;
    this.clearStableConnectionTimer();
    this.reconnectAttempts = 0;
    this.conflictCloses = 0;
  }

  private clearStableConnectionTimer() {
    if (this.stableConnectionTimer) {
      clearTimeout(this.stableConnectionTimer);
      this.stableConnectionTimer = undefined;
    }
  }

  private startStableConnectionTimer(generation: number) {
    this.clearStableConnectionTimer();
    this.stableConnectionTimer = setTimeout(() => {
      this.stableConnectionTimer = undefined;
      if (generation === this.clientGeneration && this.stateConnection.state === 'open') {
        if (this.reconnectAttempts > 0) {
          this.logger.info(`Connection stable for ${STABLE_CONNECTION_MS / 1000}s, reconnect attempts reset`);
        }
        this.reconnectAttempts = 0;
        this.conflictCloses = 0;
      }
    }, STABLE_CONNECTION_MS);
  }

  private scheduleReconnect(statusCode: number | undefined, lastDisconnect?: ConnectionState['lastDisconnect']) {
    if (this.reconnectTimer) {
      return;
    }

    const attempt = this.reconnectAttempts + 1;
    this.reconnectAttempts = attempt;
    const delayMs = reconnectDelayMs(attempt, statusCode);
    this.logger.warn(
      `Connection closed (status ${statusCode ?? 'none'}), reconnect attempt ${attempt} in ${delayMs / 1000}s`,
    );

    const generation = this.clientGeneration;
    this.reconnectAt = Date.now() + delayMs;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = undefined;
      this.reconnectAt = undefined;
      if (generation !== this.clientGeneration) {
        // Something else (API connect, restart, logout) already replaced the socket.
        return;
      }

      try {
        await this.openSocket(this.phoneNumber);
      } catch (error) {
        // No socket was created, so no close event will follow: schedule the next attempt ourselves.
        this.logger.error(`Reconnect attempt ${attempt} failed: ${error?.message ?? error}`);
        this.scheduleReconnect(statusCode, lastDisconnect);
      }
    }, delayMs);
  }

  /**
   * A retryable close is being retried (see #6). Record it so the stored status and webhook consumers don't keep
   * reporting 'open' over a dead socket: the column, the in-memory state and a connection.update all say
   * 'connecting', with the disconnection reason. 'connecting' is still auto-connected at boot (monitor setInstance),
   * so an Evolution restart keeps recovering the instance.
   */
  private async reportReconnecting(statusCode: number | undefined, lastDisconnect?: ConnectionState['lastDisconnect']) {
    this.stateConnection = { state: 'connecting', statusReason: statusCode };

    try {
      await this.recordDisconnection('connecting', new Date(), statusCode, JSON.stringify(lastDisconnect));
    } catch (error) {
      this.logger.error(`Failed to record reconnecting status: ${error?.message ?? error}`);
    }

    this.sendDataWebhook(Events.CONNECTION_UPDATE, { instance: this.instance.name, ...this.stateConnection });
  }

  /** Stores the disconnection on the instance row with the given status. */
  private recordDisconnection(
    connectionStatus: 'close' | 'connecting',
    disconnectionAt: Date,
    disconnectionReasonCode: number | undefined,
    disconnectionObject: string,
  ) {
    return this.prismaRepository.instance.update({
      where: { id: this.instanceId },
      data: { connectionStatus, disconnectionAt, disconnectionReasonCode, disconnectionObject },
    });
  }

  /** A non-retried close: STATUS_INSTANCE 'closed' webhook, the stored disconnection, and the Chatwoot event. */
  private async markClosed(statusCode: number | undefined, lastDisconnect?: ConnectionState['lastDisconnect']) {
    const disconnectionAt = new Date();
    const disconnectionObject = JSON.stringify(lastDisconnect);

    this.sendDataWebhook(Events.STATUS_INSTANCE, {
      instance: this.instance.name,
      status: 'closed',
      disconnectionAt,
      disconnectionReasonCode: statusCode,
      disconnectionObject,
    });

    await this.recordDisconnection('close', disconnectionAt, statusCode, disconnectionObject);

    if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
      this.chatwootService.eventWhatsapp(
        Events.STATUS_INSTANCE,
        { instanceName: this.instance.name, instanceId: this.instanceId },
        { instance: this.instance.name, status: 'closed' },
      );
    }
  }

  public async reloadConnection(): Promise<WASocket> {
    try {
      return await this.createClientSerialised(() => this.createClient(this.phoneNumber));
    } catch (error) {
      this.logger.error(error);
      throw new InternalServerErrorException(error?.toString());
    }
  }

  private readonly chatHandle = {
    'chats.upsert': async (chats: Chat[]) => {
      const existingChatIds = await this.prismaRepository.chat.findMany({
        where: { instanceId: this.instanceId },
        select: { remoteJid: true },
      });

      const existingChatIdSet = new Set(existingChatIds.map((chat) => chat.remoteJid));

      const chatsToInsert = chats
        .filter((chat) => !existingChatIdSet?.has(chat.id))
        .map((chat) => ({
          remoteJid: chat.id,
          instanceId: this.instanceId,
          name: cleanChatName(chat.name),
          unreadMessages: chat.unreadCount !== undefined ? chat.unreadCount : 0,
          ...this.chatStateFrom(chat),
        }));

      this.sendDataWebhook(Events.CHATS_UPSERT, chatsToInsert);

      if (chatsToInsert.length > 0) {
        if (this.configService.get<Database>('DATABASE').SAVE_DATA.CHATS)
          await this.prismaRepository.chat.createMany({ data: chatsToInsert, skipDuplicates: true });
      }
    },

    'chats.update': async (
      chats: Partial<
        proto.IConversation & { lastMessageRecvTimestamp?: number } & {
          conditional: (bufferedData: BufferedEventData) => boolean;
        }
      >[],
    ) => {
      // App-state updates are partial: forward and store only the fields each update carries (see #1).
      const states = chats.map((chat) => ({ remoteJid: chat.id, state: this.chatStateFrom(chat) }));
      const chatsRaw = chats.map((chat, i) => {
        const raw: Record<string, unknown> = {
          remoteJid: chat.id,
          instanceId: this.instanceId,
          ...states[i].state,
        };
        if (typeof chat.unreadCount === 'number') {
          raw.unreadCount = chat.unreadCount;
        }
        return raw;
      });

      this.sendDataWebhook(Events.CHATS_UPDATE, chatsRaw);

      await this.refreshChatStates(states);

      const readOnPhone = new Map<string, number>();
      for (const chat of chats) {
        // unreadCount 0 = read on the phone (authoritative). Positive values are increments Baileys derives from new
        // messages, which the status-based recount already covers; -1 = marked as unread (stored as markedAsUnread).
        if (chat.unreadCount === 0) {
          readOnPhone.set(chat.id, 0);
        }
      }

      await this.applyWhatsAppUnreadCounts(readOnPhone);
    },

    'chats.delete': async (chats: string[]) => {
      chats.forEach(
        async (chat) =>
          await this.prismaRepository.chat.deleteMany({ where: { instanceId: this.instanceId, remoteJid: chat } }),
      );

      this.sendDataWebhook(Events.CHATS_DELETE, [...chats]);
    },
  };

  private readonly contactHandle = {
    'contacts.upsert': async (contacts: Contact[]) => {
      try {
        // Name precedence and when a name may replace a stored one: see contact-names.ts.
        const names = bestNamesByJid(contacts);

        const contactsRaw: any = contacts.map((contact) => ({
          remoteJid: contact.id,
          pushName: names.get(contact.id)?.name ?? fallbackContactName(contact.id),
          profilePicUrl: null,
          instanceId: this.instanceId,
        }));

        if (contactsRaw.length > 0) {
          this.sendDataWebhook(Events.CONTACTS_UPSERT, contactsRaw);

          if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS) {
            await this.prismaRepository.contact.createMany({ data: contactsRaw, skipDuplicates: true });
            // createMany leaves existing rows as they are; a real name that arrives later still has to reach them.
            await this.applyContactNames(names);
          }

          const usersContacts = contactsRaw.filter((c) => c.remoteJid.includes('@s.whatsapp'));
          if (usersContacts) {
            await saveOnWhatsappCache(usersContacts.map((c) => ({ remoteJid: c.remoteJid })));
          }
        }

        if (
          this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
          this.localChatwoot?.enabled &&
          this.localChatwoot.importContacts &&
          contactsRaw.length
        ) {
          this.chatwootService.addHistoryContacts(
            { instanceName: this.instance.name, instanceId: this.instance.id },
            contactsRaw,
          );
          chatwootImport.importHistoryContacts(
            { instanceName: this.instance.name, instanceId: this.instance.id },
            this.localChatwoot,
          );
        }

        const updatedContacts = await Promise.all(
          contactsRaw.map(async (contact) => ({
            ...contact,
            profilePicUrl: (await this.profilePicture(contact.remoteJid)).profilePictureUrl,
          })),
        );

        if (updatedContacts.length > 0) {
          const usersContacts = updatedContacts.filter((c) => c.remoteJid.includes('@s.whatsapp'));
          if (usersContacts) {
            await saveOnWhatsappCache(usersContacts.map((c) => ({ remoteJid: c.remoteJid })));
          }

          this.sendDataWebhook(Events.CONTACTS_UPDATE, updatedContacts);
          await Promise.all(
            updatedContacts.map(async (contact) => {
              if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS) {
                await this.prismaRepository.contact.updateMany({
                  where: { remoteJid: contact.remoteJid, instanceId: this.instanceId },
                  data: { profilePicUrl: contact.profilePicUrl },
                });
              }

              if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
                const instance = { instanceName: this.instance.name, instanceId: this.instance.id };

                const findParticipant = await this.chatwootService.findContact(
                  instance,
                  contact.remoteJid.split('@')[0],
                );

                if (!findParticipant) {
                  return;
                }

                this.chatwootService.updateContact(instance, findParticipant.id, {
                  name: contact.pushName,
                  avatar_url: contact.profilePicUrl,
                });
              }
            }),
          );
        }
      } catch (error) {
        this.logger.error(`Error: ${error.message}`);
      }
    },

    'contacts.update': async (contacts: Partial<Contact>[]) => {
      // Baileys sends the sender's push name as `notify` with every received message (keyed by their LID in a LID
      // group); name precedence and when a name may replace a stored one: see contact-names.ts.
      const names = bestNamesByJid(contacts);
      const contactsRaw: { remoteJid: string; pushName?: string; profilePicUrl?: string; instanceId: string }[] = [];
      for await (const contact of contacts) {
        this.logger.debug(`Updating contact: ${JSON.stringify(contact, null, 2)}`);
        contactsRaw.push({
          remoteJid: contact.id,
          pushName: names.get(contact.id)?.name,
          profilePicUrl: (await this.profilePicture(contact.id)).profilePictureUrl,
          instanceId: this.instanceId,
        });
      }

      this.sendDataWebhook(Events.CONTACTS_UPDATE, contactsRaw);

      if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS) {
        await this.prismaRepository.$transaction(
          contactsRaw.map((contact) =>
            this.prismaRepository.contact.upsert({
              where: { remoteJid_instanceId: { remoteJid: contact.remoteJid, instanceId: contact.instanceId } },
              create: { ...contact, pushName: contact.pushName ?? fallbackContactName(contact.remoteJid) },
              update: { profilePicUrl: contact.profilePicUrl },
            }),
          ),
        );
        // A row that already existed gets a new name only by the rule in contact-names.ts.
        await this.applyContactNames(names);
      }

      //const usersContacts = contactsRaw.filter((c) => c.remoteJid.includes('@s.whatsapp'));
    },
  };

  private readonly messageHandle = {
    'messaging-history.set': async ({
      messages,
      chats,
      contacts,
      isLatest,
      progress,
      syncType,
      queuePart,
    }: {
      chats: Chat[];
      contacts: Contact[];
      messages: WAMessage[];
      isLatest?: boolean;
      progress?: number;
      syncType?: proto.HistorySync.HistorySyncType;
      /** Set when the event queue split the batch (see HistoryPart): this call processes one part of it. */
      queuePart?: HistoryPart;
    }) => {
      try {
        if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) {
          this.logger.verbose({ event: 'received on-demand history sync', messages });
        }
        // One INFO line per batch, counts and dates only, so the reach of an import can be read from the logs.
        const batchStamps = messages.map((message) => Number(message.messageTimestamp)).filter((t) => t > 0);
        // The first part of a split batch holds its chats, and does the batch-wide work done once per batch.
        const firstPart = !queuePart || queuePart.from === 0;
        this.logger.info(
          `history batch: type=${syncType} msgs=${messages.length} chats=${chats.length} contacts=${contacts.length}` +
            (queuePart ? ` part=${queuePart.from}-${queuePart.to}/${queuePart.total}` : '') +
            ` progress=${progress ?? 'n/a'} isLatest=${isLatest}` +
            (batchStamps.length
              ? ` from=${new Date(Math.min(...batchStamps) * 1000).toISOString()} to=${new Date(Math.max(...batchStamps) * 1000).toISOString()}`
              : ''),
        );

        const instance: InstanceDto = { instanceName: this.instance.name };

        let timestampLimitToImport = null;

        if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED) {
          const daysLimitToImport = this.localChatwoot?.enabled ? this.localChatwoot.daysLimitImportMessages : 1000;

          const date = new Date();
          timestampLimitToImport = new Date(date.setDate(date.getDate() - daysLimitToImport)).getTime() / 1000;

          const maxBatchTimestamp = Math.max(...messages.map((message) => message.messageTimestamp as number));

          // The first part of a split batch is always processed: it holds the chats of messages in later parts, which may
          // be recent. Its old messages are still skipped one by one below.
          const processBatch = maxBatchTimestamp >= timestampLimitToImport || queuePart?.from === 0;

          if (!processBatch) {
            return;
          }
        }

        const contactsMap = new Map();

        for (const contact of contacts) {
          if (contact.id && (contact.notify || contact.name)) {
            contactsMap.set(contact.id, { name: contact.name ?? contact.notify, jid: contact.id });
          }
        }

        const chatsRaw: ({
          remoteJid: string;
          instanceId: string;
          name?: string;
          unreadMessages: number;
        } & ChatState)[] = [];
        const knownChats: { remoteJid: string; state: ChatState }[] = [];
        // Conversation.unreadCount from history sync is WhatsApp's own count at sync time (see #1).
        const historyUnreadCounts = new Map<string, number>();
        // Only the remote JIDs, and only when there are chats to check: later parts of a split batch carry none.
        const chatsRepository = new Set(
          chats.length
            ? (
                await this.prismaRepository.chat.findMany({
                  select: { remoteJid: true },
                  where: { instanceId: this.instanceId },
                })
              ).map((chat) => chat.remoteJid)
            : [],
        );

        for (const chat of chats) {
          const state = this.chatStateFrom(chat);
          if (typeof chat.unreadCount === 'number' && chat.unreadCount >= 0) {
            historyUnreadCounts.set(chat.id, chat.unreadCount);
          }

          if (chatsRepository?.has(chat.id)) {
            knownChats.push({ remoteJid: chat.id, state });
            continue;
          }

          chatsRaw.push({
            remoteJid: chat.id,
            instanceId: this.instanceId,
            name: cleanChatName(chat.name),
            unreadMessages: historyUnreadCounts.get(chat.id) ?? 0,
            ...state,
          });
        }

        this.sendDataWebhook(Events.CHATS_SET, chatsRaw);

        if (this.configService.get<Database>('DATABASE').SAVE_DATA.HISTORIC) {
          await this.prismaRepository.chat.createMany({ data: chatsRaw, skipDuplicates: true });
          await this.refreshChatStates(knownChats);
        }

        const messagesRaw: any[] = [];

        const messagesRepository: Set<string> = new Set(
          chatwootImport.getRepositoryMessagesCache(instance) ??
            (
              await this.prismaRepository.message.findMany({
                select: { key: true },
                where: { instanceId: this.instanceId },
              })
            ).map((message) => {
              const key = message.key as { id: string };

              return key.id;
            }),
        );

        if (chatwootImport.getRepositoryMessagesCache(instance) === null) {
          chatwootImport.setRepositoryMessagesCache(instance, messagesRepository);
        }

        const skipped = { incomplete: 0, outOfRange: 0, known: 0 };

        for (const m of messages) {
          if (!m.message || !m.key || !m.messageTimestamp) {
            skipped.incomplete++;
            continue;
          }

          if (Long.isLong(m?.messageTimestamp)) {
            m.messageTimestamp = m.messageTimestamp?.toNumber();
          }

          if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED) {
            if (m.messageTimestamp <= timestampLimitToImport) {
              skipped.outOfRange++;
              continue;
            }
          }

          if (messagesRepository?.has(m.key.id)) {
            skipped.known++;
            continue;
          }
          // Remember it, so a later batch (or a repeat within this batch) doesn't queue it again.
          messagesRepository?.add(m.key.id);

          if (!m.pushName && !m.key.fromMe) {
            const participantJid = m.participant || m.key.participant || m.key.remoteJid;
            if (participantJid && contactsMap.has(participantJid)) {
              m.pushName = contactsMap.get(participantJid).name;
            } else if (participantJid) {
              m.pushName = participantJid.split('@')[0];
            }
          }

          messagesRaw.push(this.prepareMessage(m));
        }

        this.sendDataWebhook(Events.MESSAGES_SET, [...messagesRaw], true, undefined, {
          isLatest,
          progress,
        });

        if (this.configService.get<Database>('DATABASE').SAVE_DATA.HISTORIC) {
          const stored = await this.insertHistoryMessages(messagesRaw);
          this.logger.info(
            `history batch stored: type=${syncType} inserted=${stored.inserted} failed=${stored.failed}` +
              ` skippedKnown=${skipped.known} skippedIncomplete=${skipped.incomplete} skippedOutOfRange=${skipped.outOfRange}` +
              (stored.firstError ? ` firstError=${stored.firstError}` : ''),
          );
          // Forget ids that never reached the table, so a later batch or re-import can still store them.
          for (const id of stored.failedIds) {
            messagesRepository?.delete(id);
          }
          await this.applyWhatsAppUnreadCounts(await this.historyUnreadTargets(historyUnreadCounts, messagesRaw));
        }

        if (
          this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
          this.localChatwoot?.enabled &&
          this.localChatwoot.importMessages &&
          messagesRaw.length > 0
        ) {
          this.chatwootService.addHistoryMessages(
            instance,
            messagesRaw.filter((msg) => !chatwootImport.isIgnorePhoneNumber(msg.key?.remoteJid)),
          );
        }

        // Every part carries the batch's contacts, to name senders; they are stored once.
        if (firstPart) {
          await this.contactHandle['contacts.upsert'](
            contacts.filter((c) => !!c.notify || !!c.name || !!c.verifiedName),
          );
        }

        contacts = undefined;
        messages = undefined;
        chats = undefined;
      } catch (error) {
        this.logger.error(error);
      }
    },

    'messages.upsert': async (
      { messages, type, requestId }: { messages: WAMessage[]; type: MessageUpsertType; requestId?: string },
      settings: any,
    ) => {
      try {
        for (const received of messages) {
          if (
            received?.messageStubParameters?.some?.((param) =>
              [
                'No matching sessions found for message',
                'Bad MAC',
                'failed to decrypt message',
                'SessionError',
                'Invalid PreKey ID',
                'No session record',
                'No session found to decrypt message',
                'Message absent from node',
              ].some((err) => param?.includes?.(err)),
            )
          ) {
            this.logger.warn(`Message ignored with messageStubParameters: ${JSON.stringify(received, null, 2)}`);
            continue;
          }
          if (received.message?.conversation || received.message?.extendedTextMessage?.text) {
            const text = received.message?.conversation || received.message?.extendedTextMessage?.text;

            if (text == 'requestPlaceholder' && !requestId) {
              const messageId = await this.client.requestPlaceholderResend(received.key);

              this.logger.verbose(`requested placeholder resync, id=${messageId}`);
            } else if (requestId) {
              this.logger.verbose({ event: 'Message received from phone', requestId, received });
            }

            if (text == 'onDemandHistSync') {
              const messageId = await this.client.fetchMessageHistory(50, received.key, received.messageTimestamp!);
              this.logger.verbose(`requested on-demand sync, id=${messageId}`);
            }
          }

          const editedMessage =
            received?.message?.protocolMessage || received?.message?.editedMessage?.message?.protocolMessage;

          if (editedMessage) {
            // Only real edits from the original author (and revokes) touch stored rows (see #25).
            const outcome = await this.applyInboundProtocolMessage(received, editedMessage);

            if (
              outcome !== 'rejected' &&
              this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
              this.localChatwoot?.enabled
            )
              this.chatwootService.eventWhatsapp(
                'messages.edit',
                { instanceName: this.instance.name, instanceId: this.instance.id },
                editedMessage,
              );

            await this.sendDataWebhook(
              Events.MESSAGES_EDITED,
              outcome === 'rejected' ? { ...editedMessage, rejected: true } : editedMessage,
            );
          }

          if ((type !== 'notify' && type !== 'append') || editedMessage || !received?.message) {
            continue;
          }

          if (Long.isLong(received.messageTimestamp)) {
            received.messageTimestamp = received.messageTimestamp?.toNumber();
          }

          if (settings?.groupsIgnore && received.key.remoteJid.includes('@g.us')) {
            continue;
          }

          const existingChat = await this.prismaRepository.chat.findFirst({
            where: { instanceId: this.instanceId, remoteJid: received.key.remoteJid },
            select: { id: true, name: true },
          });

          const chatName = cleanChatName(received.pushName);

          if (
            existingChat &&
            chatName &&
            existingChat.name !== chatName &&
            !received.key.fromMe &&
            !received.key.remoteJid.includes('@g.us')
          ) {
            this.sendDataWebhook(Events.CHATS_UPSERT, [{ ...existingChat, name: chatName }]);
            if (this.configService.get<Database>('DATABASE').SAVE_DATA.CHATS) {
              try {
                await this.prismaRepository.chat.update({
                  where: { id: existingChat.id },
                  data: { name: chatName },
                });
              } catch {
                this.logger.verbose(`Chat insert record ignored: ${received.key.remoteJid} - ${this.instanceId}`);
              }
            }
          }

          const messageRaw = this.prepareMessage(received);

          if (messageRaw.messageType === 'pollUpdateMessage') {
            const pollCreationKey = messageRaw.message.pollUpdateMessage.pollCreationMessageKey;
            const pollMessage = (await this.getMessage(pollCreationKey, true)) as proto.IWebMessageInfo;
            const pollMessageSecret = (await this.getMessage(pollCreationKey)) as any;

            if (pollMessage) {
              const pollOptions =
                (pollMessage.message as any).pollCreationMessage?.options ||
                (pollMessage.message as any).pollCreationMessageV3?.options ||
                [];
              const pollVote = messageRaw.message.pollUpdateMessage.vote;

              const voterJid = received.key.fromMe
                ? this.instance.wuid
                : received.key.participant || received.key.remoteJid;

              let pollEncKey = pollMessageSecret?.messageContextInfo?.messageSecret;

              let successfulVoterJid = voterJid;

              if (typeof pollEncKey === 'string') {
                pollEncKey = Buffer.from(pollEncKey, 'base64');
              } else if (pollEncKey?.type === 'Buffer' && Array.isArray(pollEncKey.data)) {
                pollEncKey = Buffer.from(pollEncKey.data);
              }

              if (Buffer.isBuffer(pollEncKey) && pollEncKey.length === 44) {
                pollEncKey = Buffer.from(pollEncKey.toString('utf8'), 'base64');
              }

              if (pollVote.encPayload && pollEncKey) {
                const creatorCandidates = [
                  this.instance.wuid,
                  this.client.user?.lid,
                  pollMessage.key.participant,
                  (pollMessage.key as any).participantAlt,
                  pollMessage.key.remoteJid,
                ];

                const key = received.key as any;
                const voterCandidates = [
                  this.instance.wuid,
                  this.client.user?.lid,
                  key.participant,
                  key.participantAlt,
                  key.remoteJidAlt,
                  key.remoteJid,
                ];

                const uniqueCreators = [
                  ...new Set(creatorCandidates.filter(Boolean).map((id) => jidNormalizedUser(id))),
                ];
                const uniqueVoters = [...new Set(voterCandidates.filter(Boolean).map((id) => jidNormalizedUser(id)))];

                let decryptedVote;

                for (const creator of uniqueCreators) {
                  for (const voter of uniqueVoters) {
                    try {
                      decryptedVote = decryptPollVote(pollVote, {
                        pollCreatorJid: creator,
                        pollMsgId: pollMessage.key.id,
                        pollEncKey,
                        voterJid: voter,
                      } as any);
                      if (decryptedVote) {
                        successfulVoterJid = voter;
                        break;
                      }
                    } catch {
                      // Continue trying
                    }
                  }
                  if (decryptedVote) break;
                }

                if (decryptedVote) {
                  Object.assign(pollVote, decryptedVote);
                }
              }

              const selectedOptions = pollVote?.selectedOptions || [];

              const selectedOptionNames = pollOptions
                .filter((option) => {
                  const hash = createHash('sha256').update(option.optionName).digest();
                  return selectedOptions.some((selected) => Buffer.compare(selected, hash) === 0);
                })
                .map((option) => option.optionName);

              messageRaw.message.pollUpdateMessage.vote.selectedOptions = selectedOptionNames;

              const pollUpdates = pollOptions.map((option) => ({
                name: option.optionName,
                voters: selectedOptionNames.includes(option.optionName) ? [successfulVoterJid] : [],
              }));

              messageRaw.pollUpdates = pollUpdates;
            }
          }

          const isMedia =
            received?.message?.imageMessage ||
            received?.message?.videoMessage ||
            received?.message?.stickerMessage ||
            received?.message?.documentMessage ||
            received?.message?.documentWithCaptionMessage ||
            received?.message?.ptvMessage ||
            received?.message?.audioMessage;

          const isVideo = received?.message?.videoMessage;

          if (this.localSettings.readMessages && received.key.id !== 'status@broadcast') {
            await this.client.readMessages([received.key]);
          }

          if (this.localSettings.readStatus && received.key.id === 'status@broadcast') {
            await this.client.readMessages([received.key]);
          }

          if (
            this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
            this.localChatwoot?.enabled &&
            !received.key.id.includes('@broadcast')
          ) {
            const chatwootSentMessage = await this.chatwootService.eventWhatsapp(
              Events.MESSAGES_UPSERT,
              { instanceName: this.instance.name, instanceId: this.instanceId },
              messageRaw,
            );

            if (chatwootSentMessage?.id) {
              messageRaw.chatwootMessageId = chatwootSentMessage.id;
              messageRaw.chatwootInboxId = chatwootSentMessage.inbox_id;
              messageRaw.chatwootConversationId = chatwootSentMessage.conversation_id;
            }
          }

          if (this.configService.get<Openai>('OPENAI').ENABLED && received?.message?.audioMessage) {
            const openAiDefaultSettings = await this.prismaRepository.openaiSetting.findFirst({
              where: { instanceId: this.instanceId },
              include: { OpenaiCreds: true },
            });

            if (openAiDefaultSettings && openAiDefaultSettings.openaiCredsId && openAiDefaultSettings.speechToText) {
              messageRaw.message.speechToText = `[audio] ${await this.openaiService.speechToText(received, this)}`;
            }
          }

          if (this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { pollUpdates, ...messageData } = messageRaw;
            const { message: msg, created } = await this.createMessageOnce(messageData);

            const { remoteJid } = received.key;
            const timestamp = msg.messageTimestamp;
            const fromMe = received.key.fromMe.toString();
            const messageKey = `${remoteJid}_${timestamp}_${fromMe}`;

            const cachedTimestamp = await this.baileysCache.get(messageKey);

            if (!cachedTimestamp) {
              if (!received.key.fromMe) {
                if (msg.status === status[3]) {
                  this.logger.log(`Update not read messages ${remoteJid}`);
                  await this.updateChatUnreadMessages(remoteJid);
                } else if (msg.status === status[4]) {
                  this.logger.log(`Update readed messages ${remoteJid} - ${timestamp}`);
                  await this.updateMessagesReadedByTimestamp(remoteJid, timestamp);
                }
              } else {
                // is send message by me
                this.logger.log(`Update readed messages ${remoteJid} - ${timestamp}`);
                await this.updateMessagesReadedByTimestamp(remoteJid, timestamp);
              }

              await this.baileysCache.set(messageKey, true, this.MESSAGE_CACHE_TTL_SECONDS);
            } else {
              this.logger.info(`Update readed messages duplicated ignored [avoid deadlock]: ${messageKey}`);
            }

            // A duplicate (already stored, e.g. by history sync) keeps its stored media.
            if (isMedia && created) {
              if (this.configService.get<S3>('S3').ENABLE) {
                try {
                  if (isVideo && !this.configService.get<S3>('S3').SAVE_VIDEO) {
                    this.logger.warn('Video upload is disabled. Skipping video upload.');
                    // Skip video upload by returning early from this block
                    return;
                  }

                  const message: any = received;

                  // Verificação adicional para garantir que há conteúdo de mídia real
                  const hasRealMedia = this.hasValidMediaContent(message);

                  if (!hasRealMedia) {
                    this.logger.warn('Message detected as media but contains no valid media content');
                  } else {
                    const media = await this.getBase64FromMediaMessage({ message }, true);

                    if (!media) {
                      this.logger.verbose('No valid media to upload (messageContextInfo only), skipping MinIO');
                      return;
                    }

                    const { buffer, mediaType, fileName, size } = media;
                    const mimetype = mimeTypes.lookup(fileName).toString();
                    const fullName = join(
                      `${this.instance.id}`,
                      received.key.remoteJid,
                      mediaType,
                      `${Date.now()}_${fileName}`,
                    );
                    await s3Service.uploadFile(fullName, buffer, size.fileLength?.low, { 'Content-Type': mimetype });

                    await this.prismaRepository.media.create({
                      data: {
                        messageId: msg.id,
                        instanceId: this.instanceId,
                        type: mediaType,
                        fileName: fullName,
                        mimetype,
                      },
                    });

                    const mediaUrl = await s3Service.getObjectUrl(fullName);

                    messageRaw.message.mediaUrl = mediaUrl;

                    await this.prismaRepository.message.update({ where: { id: msg.id }, data: messageRaw });
                  }
                } catch (error) {
                  this.logger.error(['Error on upload file to minio', error?.message, error?.stack]);
                }
              }
            }
          }

          if (this.localWebhook.enabled) {
            if (isMedia && this.localWebhook.webhookBase64) {
              try {
                const buffer = await downloadMediaMessage(
                  { key: received.key, message: received?.message },
                  'buffer',
                  {},
                  { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
                );

                if (buffer) {
                  messageRaw.message.base64 = buffer.toString('base64');
                } else {
                  // retry to download media
                  const buffer = await downloadMediaMessage(
                    { key: received.key, message: received?.message },
                    'buffer',
                    {},
                    { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
                  );

                  if (buffer) {
                    messageRaw.message.base64 = buffer.toString('base64');
                  }
                }
              } catch (error) {
                this.logger.error(['Error converting media to base64', error?.message]);
              }
            }
          }

          this.logger.verbose(messageRaw);

          sendTelemetry(`received.message.${messageRaw.messageType ?? 'unknown'}`);
          if (messageRaw.key.remoteJid?.includes('@lid') && messageRaw.key.remoteJidAlt) {
            messageRaw.key.remoteJid = messageRaw.key.remoteJidAlt;
          }

          this.sendDataWebhook(Events.MESSAGES_UPSERT, messageRaw);

          await chatbotController.emit({
            instance: { instanceName: this.instance.name, instanceId: this.instanceId },
            remoteJid: messageRaw.key.remoteJid,
            msg: messageRaw,
            pushName: messageRaw.pushName,
          });

          const contact = await this.prismaRepository.contact.findFirst({
            where: { remoteJid: received.key.remoteJid, instanceId: this.instanceId },
          });

          const contactRaw: {
            remoteJid: string;
            pushName: string;
            profilePicUrl?: string;
            instanceId: string;
          } = {
            remoteJid: received.key.remoteJid,
            pushName: received.key.fromMe ? '' : received.key.fromMe == null ? '' : cleanContactName(received.pushName),
            profilePicUrl: (await this.profilePicture(received.key.remoteJid)).profilePictureUrl,
            instanceId: this.instanceId,
          };

          if (contactRaw.remoteJid === 'status@broadcast') {
            continue;
          }

          if (contactRaw.remoteJid.includes('@s.whatsapp') || contactRaw.remoteJid.includes('@lid')) {
            await saveOnWhatsappCache([
              {
                remoteJid:
                  messageRaw.key.addressingMode === 'lid' ? messageRaw.key.remoteJidAlt : messageRaw.key.remoteJid,
                remoteJidAlt: messageRaw.key.remoteJidAlt,
                lid: messageRaw.key.addressingMode === 'lid' ? 'lid' : null,
              },
            ]);
          }

          if (contact) {
            this.sendDataWebhook(Events.CONTACTS_UPDATE, contactRaw);

            if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
              await this.chatwootService.eventWhatsapp(
                Events.CONTACTS_UPDATE,
                { instanceName: this.instance.name, instanceId: this.instanceId },
                contactRaw,
              );
            }

            if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS)
              await this.prismaRepository.contact.upsert({
                where: { remoteJid_instanceId: { remoteJid: contactRaw.remoteJid, instanceId: contactRaw.instanceId } },
                create: contactRaw,
                update: contactRaw,
              });

            continue;
          }

          this.sendDataWebhook(Events.CONTACTS_UPSERT, contactRaw);

          if (this.configService.get<Database>('DATABASE').SAVE_DATA.CONTACTS)
            await this.prismaRepository.contact.upsert({
              where: { remoteJid_instanceId: { remoteJid: contactRaw.remoteJid, instanceId: contactRaw.instanceId } },
              update: contactRaw,
              create: contactRaw,
            });
        }
      } catch (error) {
        this.logger.error(error);
      }
    },

    /**
     * @param replayed the updates were held because their message was not stored yet, and are now applied (see
     *   replayHeldMessageUpdates). They passed the duplicate check when they first arrived.
     */
    'messages.update': async (
      args: { update: Partial<WAMessage>; key: WAMessageKey }[],
      settings: any,
      replayed = false,
    ) => {
      this.logger.verbose(`Update messages ${JSON.stringify(args, undefined, 2)}`);

      const readChatToUpdate: Record<string, true> = {}; // {remoteJid: true}

      for await (const { key, update } of args) {
        if (settings?.groupsIgnore && key.remoteJid?.includes('@g.us')) {
          continue;
        }

        const updateKey = `${this.instance.id}_${key.id}_${update.status}`;

        const cached = replayed ? undefined : await this.baileysCache.get(updateKey);

        const secondsSinceEpoch = Math.floor(Date.now() / 1000);
        this.logger.verbose({
          event: 'CACHE',
          cached,
          updateKey,
          messageTimestamp: update.messageTimestamp,
          secondsSinceEpoch,
        });

        if (
          (update.messageTimestamp && update.messageTimestamp === cached) ||
          (!update.messageTimestamp && secondsSinceEpoch === cached)
        ) {
          this.logger.info(`Update Message duplicated ignored [avoid deadlock]: ${updateKey}`);
          continue;
        }

        if (update.messageTimestamp) {
          await this.baileysCache.set(updateKey, update.messageTimestamp, 30 * 60);
        } else {
          await this.baileysCache.set(updateKey, secondsSinceEpoch, 30 * 60);
        }

        if (status[update.status] === 'READ' && key.fromMe) {
          if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
            this.chatwootService.eventWhatsapp(
              'messages.read',
              { instanceName: this.instance.name, instanceId: this.instanceId },
              { key: key },
            );
          }
        }

        if (key.remoteJid !== 'status@broadcast' && key.id !== undefined) {
          let pollUpdates: any;

          if (update.pollUpdates) {
            const pollCreation = await this.getMessage(key);

            if (pollCreation) {
              pollUpdates = getAggregateVotesInPollMessage({
                message: pollCreation as proto.IMessage,
                pollUpdates: update.pollUpdates,
              });
            }
          }

          const message: any = {
            keyId: key.id,
            remoteJid: key?.remoteJid,
            fromMe: key.fromMe,
            participant: key?.participant,
            status: status[update.status] ?? 'SERVER_ACK',
            pollUpdates,
            instanceId: this.instanceId,
          };

          if (update.message) {
            message.message = update.message;
          }

          let findMessage: any;
          const configDatabaseData = this.configService.get<Database>('DATABASE').SAVE_DATA;
          if (configDatabaseData.HISTORIC || configDatabaseData.NEW_MESSAGE) {
            // Use raw SQL to avoid JSON path issues
            const protocolMapKey = `protocol_${key.id}`;
            const originalMessageId = (await this.baileysCache.get(protocolMapKey)) as string;

            if (originalMessageId) {
              message.keyId = originalMessageId;
            }

            const searchId = originalMessageId || key.id;

            const findStoredMessage = async () => {
              const messages = (await this.prismaRepository.$queryRaw`
                SELECT * FROM "Message"
                WHERE "instanceId" = ${this.instanceId}
                AND "key"->>'id' = ${searchId}
                LIMIT 1
              `) as any[];
              return messages[0] || null;
            };
            findMessage = await findStoredMessage();

            // A send stores its row after the relay, so its ack can get here first (see #67). Keep the update:
            // createMessageOnce applies it once the row exists. Only for sent messages, and only when new messages
            // are stored at all. An update for an inbound message we never stored is still skipped.
            if (!findMessage?.id && !replayed && key.fromMe && configDatabaseData.NEW_MESSAGE) {
              if (this.pendingMessageUpdates.hold(searchId, { key, update })) {
                this.logger.verbose(`Message ${searchId} is not stored yet. Holding its update until it is.`);
                continue;
              }

              // The row was stored while the lookup ran, so nothing will apply a held update. Look again.
              findMessage = await findStoredMessage();
            }

            if (!findMessage?.id) {
              this.logger.warn(`Original message not found for update. Skipping. Key: ${JSON.stringify(key)}`);
              continue;
            }
            message.messageId = findMessage.id;
          }

          if (update.message === null && update.status === undefined) {
            this.sendDataWebhook(Events.MESSAGES_DELETE, { ...key, status: 'DELETED' });

            if (this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE)
              await this.prismaRepository.messageUpdate.create({ data: message });

            if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
              this.chatwootService.eventWhatsapp(
                Events.MESSAGES_DELETE,
                { instanceName: this.instance.name, instanceId: this.instanceId },
                { key: key },
              );
            }

            continue;
          }

          if (findMessage && update.status !== undefined && status[update.status] !== findMessage.status) {
            if (!key.fromMe && key.remoteJid) {
              readChatToUpdate[key.remoteJid] = true;

              const { remoteJid } = key;
              const timestamp = findMessage.messageTimestamp;
              const fromMe = key.fromMe.toString();
              const messageKey = `${remoteJid}_${timestamp}_${fromMe}`;

              const cachedTimestamp = await this.baileysCache.get(messageKey);

              if (!cachedTimestamp) {
                if (status[update.status] === status[4]) {
                  this.logger.log(`Update as read in message.update ${remoteJid} - ${timestamp}`);
                  await this.updateMessagesReadedByTimestamp(remoteJid, timestamp);
                  await this.baileysCache.set(messageKey, true, this.MESSAGE_CACHE_TTL_SECONDS);
                }

                await this.prismaRepository.message.update({
                  where: { id: findMessage.id },
                  data: { status: status[update.status] },
                });
              } else {
                this.logger.info(
                  `Update readed messages duplicated ignored in message.update [avoid deadlock]: ${messageKey}`,
                );
              }
            } else if (key.fromMe && sentStatusAdvances(findMessage.status, status[update.status])) {
              // A sent message's status follows its receipts, upward only (see #67). The condition is repeated in
              // the UPDATE because a held ack is applied from the send path while later receipts run on the queue.
              await this.prismaRepository.message.updateMany({
                where: {
                  id: findMessage.id,
                  OR: [{ status: null }, { status: { in: sentStatusesBelow(status[update.status]) } }],
                },
                data: { status: status[update.status] },
              });
            }
          }

          this.sendDataWebhook(Events.MESSAGES_UPDATE, message);

          if (this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { message: _msg, ...messageData } = message;
            await this.prismaRepository.messageUpdate.create({ data: messageData });
          }

          // The chat's unread counter is recounted below (readChatToUpdate). It used to be forced to 0 here on ANY
          // status update in the chat, which reported chats as read that weren't (see #1).
        }
      }

      await Promise.all(Object.keys(readChatToUpdate).map((remoteJid) => this.updateChatUnreadMessages(remoteJid)));
    },
  };

  private readonly groupHandler = {
    'groups.upsert': (groupMetadata: GroupMetadata[]) => {
      this.sendDataWebhook(Events.GROUPS_UPSERT, groupMetadata);
    },

    'groups.update': (groupMetadataUpdate: Partial<GroupMetadata>[]) => {
      this.sendDataWebhook(Events.GROUPS_UPDATE, groupMetadataUpdate);

      groupMetadataUpdate.forEach((group) => {
        if (isJidGroup(group.id)) {
          this.updateGroupMetadataCache(group.id);
        }
      });
    },

    'group-participants.update': async (participantsUpdate: {
      id: string;
      participants: string[];
      action: ParticipantAction;
    }) => {
      // ENHANCEMENT: Adds participantsData field while maintaining backward compatibility
      // MAINTAINS: participants: string[] (original JID strings)
      // ADDS: participantsData: { jid: string, phoneNumber: string, name?: string, imgUrl?: string }[]
      // This enables LID to phoneNumber conversion without breaking existing webhook consumers

      // Helper to normalize participantId as phone number
      const normalizePhoneNumber = (id: string | null | undefined): string => {
        // Remove @lid, @s.whatsapp.net suffixes and extract just the number part
        return String(id || '').split('@')[0];
      };

      try {
        // Usa o mesmo método que o endpoint /group/participants
        const groupParticipants = await this.findParticipants({ groupJid: participantsUpdate.id });

        // Validação para garantir que temos dados válidos
        if (!groupParticipants?.participants || !Array.isArray(groupParticipants.participants)) {
          throw new Error('Invalid participant data received from findParticipants');
        }

        // Filtra apenas os participantes que estão no evento
        const resolvedParticipants = participantsUpdate.participants.map((participantId) => {
          const participantData = groupParticipants.participants.find((p) => p.id === participantId);

          let phoneNumber: string;
          if (participantData?.phoneNumber) {
            phoneNumber = participantData.phoneNumber;
          } else {
            phoneNumber = normalizePhoneNumber(participantId);
          }

          return {
            jid: participantId,
            phoneNumber,
            name: participantData?.name,
            imgUrl: participantData?.imgUrl,
          };
        });

        // Mantém formato original + adiciona dados resolvidos
        const enhancedParticipantsUpdate = {
          ...participantsUpdate,
          participants: participantsUpdate.participants, // Mantém array original de strings
          // Adiciona dados resolvidos em campo separado
          participantsData: resolvedParticipants,
        };

        this.sendDataWebhook(Events.GROUP_PARTICIPANTS_UPDATE, enhancedParticipantsUpdate);
      } catch (error) {
        this.logger.error(
          `Failed to resolve participant data for GROUP_PARTICIPANTS_UPDATE webhook: ${error.message} | Group: ${participantsUpdate.id} | Participants: ${participantsUpdate.participants.length}`,
        );
        // Fallback - envia sem conversão
        this.sendDataWebhook(Events.GROUP_PARTICIPANTS_UPDATE, participantsUpdate);
      }

      this.updateGroupMetadataCache(participantsUpdate.id);
    },
  };

  private readonly labelHandle = {
    [Events.LABELS_EDIT]: async (label: Label) => {
      this.sendDataWebhook(Events.LABELS_EDIT, { ...label, instance: this.instance.name });

      const labelsRepository = await this.prismaRepository.label.findMany({ where: { instanceId: this.instanceId } });

      const savedLabel = labelsRepository.find((l) => l.labelId === label.id);
      if (label.deleted && savedLabel) {
        await this.prismaRepository.label.delete({
          where: { labelId_instanceId: { instanceId: this.instanceId, labelId: label.id } },
        });
        this.sendDataWebhook(Events.LABELS_EDIT, { ...label, instance: this.instance.name });
        return;
      }

      const labelName = label.name.replace(/[^\x20-\x7E]/g, '');
      if (!savedLabel || savedLabel.color !== `${label.color}` || savedLabel.name !== labelName) {
        if (this.configService.get<Database>('DATABASE').SAVE_DATA.LABELS) {
          const labelData = {
            color: `${label.color}`,
            name: labelName,
            labelId: label.id,
            predefinedId: label.predefinedId,
            instanceId: this.instanceId,
          };
          await this.prismaRepository.label.upsert({
            where: { labelId_instanceId: { instanceId: labelData.instanceId, labelId: labelData.labelId } },
            update: labelData,
            create: labelData,
          });
        }
      }
    },

    [Events.LABELS_ASSOCIATION]: async (
      data: { association: LabelAssociation; type: 'remove' | 'add' },
      database: Database,
    ) => {
      this.logger.info(
        `labels association - ${data?.association?.chatId} (${data.type}-${data?.association?.type}): ${data?.association?.labelId}`,
      );
      if (database.SAVE_DATA.CHATS) {
        const instanceId = this.instanceId;
        const chatId = data.association.chatId;
        const labelId = data.association.labelId;

        if (data.type === 'add') {
          await this.addLabel(labelId, instanceId, chatId);
        } else if (data.type === 'remove') {
          await this.removeLabel(labelId, instanceId, chatId);
        }
      }

      this.sendDataWebhook(Events.LABELS_ASSOCIATION, {
        instance: this.instance.name,
        type: data.type,
        chatId: data.association.chatId,
        labelId: data.association.labelId,
      });
    },
  };

  /**
   * Queues every event batch from the socket on the instance's event queue (see #50). The persistable part is written
   * to Redis right here, synchronously, so stream order matches arrival order and nothing awaits Redis. A history batch
   * too large for one stream entry arrives at processEvents as several parts (see HistoryPart, #74).
   */
  private eventHandler(client: WASocket, generation: number) {
    this.clientEventsUnsubscribe = client.ev.process(async (events) => {
      if (generation !== this.clientGeneration) {
        return;
      }

      this.observeEvents(events as EventMap);

      this.eventQueue.submit(events as EventMap, (part, ctx) => this.processEvents(part, generation, ctx));
    });
  }

  /**
   * Processes one event batch, live (generation = the socket it came from) or replayed from Redis (generation = null).
   *
   * Socket-lifecycle events (call, connection.update, creds.update, presence.update) are only acted on while their
   * socket is still current: a late `close` from a replaced socket must never trigger a reconnect. Data events are
   * always processed: WhatsApp already considers them delivered and will not send them again.
   *
   * Each handler runs as its own step: the step name is what a queue timeout reports, and one failing handler no
   * longer skips the rest of the batch.
   */
  private async processEvents(events: EventMap, generation: number | null, ctx: QueueItemContext) {
    if (this.endSession) {
      return;
    }

    const step = async (name: string, run: () => unknown) => {
      ctx.step = name;
      try {
        await run();
      } catch (error) {
        this.logger.error({ localError: `event handler ${name}`, error: error?.message ?? error, stack: error?.stack });
      }
    };

    const isLive = generation !== null;
    const socketCurrent = isLive && generation === this.clientGeneration;
    const database = this.configService.get<Database>('DATABASE');

    let settings: any;
    ctx.step = 'findSettings';
    try {
      settings = await this.findSettings();
    } catch (error) {
      this.logger.error({ localError: 'event handler findSettings', error: error?.message ?? error });
    }

    if (socketCurrent) {
      if (events.call) {
        await step('call', async () => {
          const call = events.call[0];

          if (settings?.rejectCall && call.status == 'offer') {
            this.client.rejectCall(call.id, call.from);
          }

          if (settings?.msgCall?.trim().length > 0 && call.status == 'offer') {
            if (call.from.endsWith('@lid')) {
              call.from = await this.client.signalRepository.lidMapping.getPNForLID(call.from as string);
            }
            const msg = await this.client.sendMessage(call.from, { text: settings.msgCall });

            this.client.ev.emit('messages.upsert', { messages: [msg], type: 'notify' });
          }

          this.sendDataWebhook(Events.CALL, call);
        });
      }

      if (events['connection.update']) {
        ctx.step = 'connection.update';
        // Not awaited, as before: it can wait on reconnect bookkeeping that must not hold the queue.
        this.connectionUpdate(events['connection.update'], generation).catch((error) =>
          this.logger.error({ localError: 'connection.update', error: error?.message ?? error }),
        );
      }

      if (events['creds.update']) {
        ctx.step = 'creds.update';
        Promise.resolve(this.instance.authState.saveCreds()).catch((error) =>
          this.logger.error({ localError: 'creds.update', error: error?.message ?? error }),
        );
      }

      if (events['presence.update']) {
        const payload = events['presence.update'];

        if (!(settings?.groupsIgnore && payload.id.includes('@g.us'))) {
          this.sendDataWebhook(Events.PRESENCE_UPDATE, payload);
        }
      }
    }

    if (events['messaging-history.set']) {
      await step('messaging-history.set', () =>
        this.messageHandle['messaging-history.set'](events['messaging-history.set']),
      );
    }

    if (events['messages.upsert']) {
      await step('messages.upsert', () => this.messageHandle['messages.upsert'](events['messages.upsert'], settings));
    }

    if (events['messages.update']) {
      await step('messages.update', () => this.messageHandle['messages.update'](events['messages.update'], settings));
    }

    if (events['message-receipt.update']) {
      await step('message-receipt.update', async () => {
        const payload = events['message-receipt.update'] as MessageUserReceiptUpdate[];
        const remotesJidMap: Record<string, number> = {};

        for (const event of payload) {
          if (typeof event.key.remoteJid === 'string' && typeof event.receipt.readTimestamp === 'number') {
            remotesJidMap[event.key.remoteJid] = event.receipt.readTimestamp;
          }
        }

        await Promise.all(
          Object.keys(remotesJidMap).map(async (remoteJid) =>
            this.updateMessagesReadedByTimestamp(remoteJid, remotesJidMap[remoteJid]),
          ),
        );
      });
    }

    if (!settings?.groupsIgnore) {
      if (events['groups.upsert']) {
        await step('groups.upsert', () => this.groupHandler['groups.upsert'](events['groups.upsert']));
      }

      if (events['groups.update']) {
        await step('groups.update', () => this.groupHandler['groups.update'](events['groups.update']));
      }

      if (events['group-participants.update']) {
        await step('group-participants.update', () =>
          this.groupHandler['group-participants.update'](events['group-participants.update'] as any),
        );
      }
    }

    if (events['chats.upsert']) {
      await step('chats.upsert', () => this.chatHandle['chats.upsert'](events['chats.upsert']));
    }

    if (events['chats.update']) {
      await step('chats.update', () => this.chatHandle['chats.update'](events['chats.update']));
    }

    if (events['chats.delete']) {
      await step('chats.delete', () => this.chatHandle['chats.delete'](events['chats.delete']));
    }

    if (events['contacts.upsert']) {
      await step('contacts.upsert', () => this.contactHandle['contacts.upsert'](events['contacts.upsert']));
    }

    if (events['contacts.update']) {
      await step('contacts.update', () => this.contactHandle['contacts.update'](events['contacts.update']));
    }

    if (events[Events.LABELS_ASSOCIATION]) {
      await step(Events.LABELS_ASSOCIATION, () =>
        this.labelHandle[Events.LABELS_ASSOCIATION](events[Events.LABELS_ASSOCIATION], database),
      );
    }

    if (events[Events.LABELS_EDIT]) {
      await step(Events.LABELS_EDIT, () => this.labelHandle[Events.LABELS_EDIT](events[Events.LABELS_EDIT]));
    }

    ctx.step = undefined;
  }

  /**
   * Writes real names onto "Contact" rows that already exist, by the rule in contact-names.ts: an address-book name
   * replaces any name, a push name or business name only a placeholder (no name, or the JID's digits). Each update is
   * conditional on the name read just before, so a name written meanwhile by another event is not overwritten.
   */
  private async applyContactNames(names: Map<string, PickedContactName>) {
    const jids = [...names.keys()];
    const CHUNK = 500;
    for (let i = 0; i < jids.length; i += CHUNK) {
      const existing = await this.prismaRepository.contact.findMany({
        where: { instanceId: this.instanceId, remoteJid: { in: jids.slice(i, i + CHUNK) } },
        select: { remoteJid: true, pushName: true },
      });
      const updates = existing
        .filter((row) => shouldReplaceContactName(row.pushName, names.get(row.remoteJid), row.remoteJid))
        .map((row) =>
          this.prismaRepository.contact.updateMany({
            where: { instanceId: this.instanceId, remoteJid: row.remoteJid, pushName: row.pushName },
            data: { pushName: names.get(row.remoteJid).name },
          }),
        );
      if (updates.length > 0) {
        await this.prismaRepository.$transaction(updates);
      }
    }
  }

  /**
   * Stores a history batch without letting one bad row drop the rest. createMany is one statement, so a single row
   * Postgres refuses (a NUL character in jsonb, for one) used to fail the whole batch, logged only at ERROR. On failure
   * the batch is retried in chunks, and a failing chunk row by row; rows that still fail are counted, not thrown.
   */
  private async insertHistoryMessages(rows: any[]) {
    const result = { inserted: 0, failed: 0, failedIds: [] as string[], firstError: undefined as string | undefined };
    const describe = (error: any) =>
      String(error?.code ?? error?.meta?.code ?? error?.name ?? 'error') +
      ':' +
      String(error?.meta?.message ?? error?.message ?? '')
        .replace(/\s+/g, ' ')
        .slice(0, 200);

    const insert = async (data: any[]) =>
      (await this.prismaRepository.message.createMany({ data, skipDuplicates: true })).count;

    try {
      result.inserted = await insert(rows);
      return result;
    } catch (error) {
      result.firstError = describe(error);
    }

    const CHUNK = 250;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      try {
        result.inserted += await insert(chunk);
        continue;
      } catch {
        // fall through to one row at a time
      }
      for (const row of chunk) {
        try {
          result.inserted += await insert([row]);
        } catch (error) {
          result.failed++;
          if (row?.key?.id) result.failedIds.push(row.key.id);
          result.firstError ??= describe(error);
        }
      }
    }

    return result;
  }

  private historySyncNotification(msg: proto.Message.IHistorySyncNotification) {
    const instance: InstanceDto = { instanceName: this.instance.name };

    if (
      this.configService.get<Chatwoot>('CHATWOOT').ENABLED &&
      this.localChatwoot?.enabled &&
      this.localChatwoot.importMessages &&
      this.isSyncNotificationFromUsedSyncType(msg)
    ) {
      if (msg.chunkOrder === 1) {
        this.chatwootService.startImportHistoryMessages(instance);
      }

      if (msg.progress === 100) {
        setTimeout(() => {
          this.chatwootService.importHistoryMessages(instance);
        }, 10000);
      }
    }

    return true;
  }

  private isSyncNotificationFromUsedSyncType(msg: proto.Message.IHistorySyncNotification) {
    return (
      (this.localSettings.syncFullHistory && msg?.syncType === 2) ||
      (!this.localSettings.syncFullHistory && msg?.syncType === 3)
    );
  }

  public async profilePicture(number: string) {
    const jid = createJid(number);

    try {
      const profilePictureUrl = await this.client.profilePictureUrl(jid, 'image');

      return { wuid: jid, profilePictureUrl };
    } catch {
      return { wuid: jid, profilePictureUrl: null };
    }
  }

  public async getStatus(number: string) {
    const jid = createJid(number);

    try {
      return { wuid: jid, status: (await this.client.fetchStatus(jid))[0]?.status };
    } catch {
      return { wuid: jid, status: null };
    }
  }

  public async fetchProfile(instanceName: string, number?: string) {
    const jid = number ? createJid(number) : this.client?.user?.id;

    const onWhatsapp = (await this.whatsappNumber({ numbers: [jid] }))?.shift();

    if (!onWhatsapp.exists) {
      throw new BadRequestException(onWhatsapp);
    }

    try {
      if (number) {
        const info = (await this.whatsappNumber({ numbers: [jid] }))?.shift();
        const picture = await this.profilePicture(info?.jid);
        const status = await this.getStatus(info?.jid);
        const business = await this.fetchBusinessProfile(info?.jid);

        return {
          wuid: info?.jid || jid,
          name: info?.name,
          numberExists: info?.exists,
          picture: picture?.profilePictureUrl,
          status: status?.status,
          isBusiness: business.isBusiness,
          email: business?.email,
          description: business?.description,
          website: business?.website?.shift(),
        };
      } else {
        const instanceNames = instanceName ? [instanceName] : null;
        const info: Instance = await waMonitor.instanceInfo(instanceNames);
        const business = await this.fetchBusinessProfile(jid);

        return {
          wuid: jid,
          name: info?.profileName,
          numberExists: true,
          picture: info?.profilePicUrl,
          status: info?.connectionStatus,
          isBusiness: business.isBusiness,
          email: business?.email,
          description: business?.description,
          website: business?.website?.shift(),
        };
      }
    } catch {
      return { wuid: jid, name: null, picture: null, status: null, os: null, isBusiness: false };
    }
  }

  public async offerCall({ number, isVideo, callDuration }: OfferCallDto) {
    const jid = createJid(number);

    try {
      // const call = await this.client.offerCall(jid, isVideo);
      // setTimeout(() => this.client.terminateCall(call.id, call.to), callDuration * 1000);

      // return call;
      return { id: '123', jid, isVideo, callDuration };
    } catch (error) {
      return error;
    }
  }

  private async sendMessage(
    sender: string,
    message: any,
    mentions: any,
    linkPreview: any,
    quoted: any,
    messageId?: string,
    ephemeralExpiration?: number,
    contextInfo?: any,
    // participants?: GroupParticipant[],
  ) {
    sender = sender.toLowerCase();

    const option: any = { quoted };

    if (isJidGroup(sender)) {
      option.useCachedGroupMetadata = true;
      // if (participants)
      //   option.cachedGroupMetadata = async () => {
      //     return { participants: participants as GroupParticipant[] };
      //   };
    }

    if (ephemeralExpiration) option.ephemeralExpiration = ephemeralExpiration;

    // NOTE: NÃO DEVEMOS GERAR O messageId AQUI, SOMENTE SE VIER INFORMADO POR PARAMETRO. A GERAÇÃO ANTERIOR IMPEDE O WZAP DE IDENTIFICAR A SOURCE.
    if (messageId) option.messageId = messageId;

    if (message['viewOnceMessage']) {
      const m = generateWAMessageFromContent(sender, message, {
        timestamp: new Date(),
        userJid: this.instance.wuid,
        messageId,
        quoted,
      });
      const id = await this.client.relayMessage(sender, message, { messageId });
      m.key = { id: id, remoteJid: sender, participant: isPnUser(sender) ? sender : undefined, fromMe: true };
      for (const [key, value] of Object.entries(m)) {
        if (!value || (isArray(value) && value.length) === 0) {
          delete m[key];
        }
      }
      return m;
    }

    if (
      !message['audio'] &&
      !message['poll'] &&
      !message['sticker'] &&
      !message['conversation'] &&
      sender !== 'status@broadcast'
    ) {
      if (message['reactionMessage']) {
        return await this.client.sendMessage(
          sender,
          {
            react: { text: message['reactionMessage']['text'], key: message['reactionMessage']['key'] },
          } as unknown as AnyMessageContent,
          option as unknown as MiscMessageGenerationOptions,
        );
      }
    }

    if (contextInfo) {
      message['contextInfo'] = contextInfo;
    }

    if (message['conversation']) {
      return await this.client.sendMessage(
        sender,
        {
          text: message['conversation'],
          mentions,
          linkPreview: linkPreview,
          contextInfo: message['contextInfo'],
        } as unknown as AnyMessageContent,
        option as unknown as MiscMessageGenerationOptions,
      );
    }

    if (!message['audio'] && !message['poll'] && !message['sticker'] && sender != 'status@broadcast') {
      return await this.client.sendMessage(
        sender,
        {
          forward: { key: { remoteJid: this.instance.wuid, fromMe: true }, message },
          mentions,
          contextInfo: message['contextInfo'],
        },
        option as unknown as MiscMessageGenerationOptions,
      );
    }

    if (sender === 'status@broadcast') {
      let jidList;
      if (message['status'].option.allContacts) {
        const contacts = await this.prismaRepository.contact.findMany({
          where: { instanceId: this.instanceId, remoteJid: { not: { endsWith: '@g.us' } } },
        });

        jidList = contacts.map((contact) => contact.remoteJid);
      } else {
        jidList = message['status'].option.statusJidList;
      }

      const batchSize = 10;

      const batches = Array.from({ length: Math.ceil(jidList.length / batchSize) }, (_, i) =>
        jidList.slice(i * batchSize, i * batchSize + batchSize),
      );

      let msgId: string | null = null;

      let firstMessage: WAMessage;

      const firstBatch = batches.shift();

      if (firstBatch) {
        firstMessage = await this.client.sendMessage(
          sender,
          message['status'].content as unknown as AnyMessageContent,
          {
            backgroundColor: message['status'].option.backgroundColor,
            font: message['status'].option.font,
            statusJidList: firstBatch,
          } as unknown as MiscMessageGenerationOptions,
        );

        msgId = firstMessage.key.id;
      }

      if (batches.length === 0) return firstMessage;

      await Promise.allSettled(
        batches.map(async (batch) => {
          const messageSent = await this.client.sendMessage(
            sender,
            message['status'].content as unknown as AnyMessageContent,
            {
              backgroundColor: message['status'].option.backgroundColor,
              font: message['status'].option.font,
              statusJidList: batch,
              messageId: msgId,
            } as unknown as MiscMessageGenerationOptions,
          );

          return messageSent;
        }),
      );

      return firstMessage;
    }

    return await this.client.sendMessage(
      sender,
      message as unknown as AnyMessageContent,
      option as unknown as MiscMessageGenerationOptions,
    );
  }

  private async sendMessageWithTyping<T = proto.IMessage>(
    number: string,
    message: T,
    options?: Options,
    isIntegration = false,
  ) {
    const isWA = (await this.whatsappNumber({ numbers: [number] }))?.shift();

    if (!isWA.exists && !isJidGroup(isWA.jid) && !isWA.jid.includes('@broadcast')) {
      throw new BadRequestException(isWA);
    }

    const sender = isWA.jid.toLowerCase();

    this.logger.verbose(`Sending message to ${sender}`);

    try {
      if (options?.delay) {
        this.logger.verbose(`Typing for ${options.delay}ms to ${sender}`);
        if (options.delay > 20000) {
          let remainingDelay = options.delay;
          while (remainingDelay > 20000) {
            await this.client.presenceSubscribe(sender);

            await this.client.sendPresenceUpdate((options.presence as WAPresence) ?? 'composing', sender);

            await delay(20000);

            await this.client.sendPresenceUpdate('paused', sender);

            remainingDelay -= 20000;
          }
          if (remainingDelay > 0) {
            await this.client.presenceSubscribe(sender);

            await this.client.sendPresenceUpdate((options.presence as WAPresence) ?? 'composing', sender);

            await delay(remainingDelay);

            await this.client.sendPresenceUpdate('paused', sender);
          }
        } else {
          await this.client.presenceSubscribe(sender);

          await this.client.sendPresenceUpdate((options.presence as WAPresence) ?? 'composing', sender);

          await delay(options.delay);

          await this.client.sendPresenceUpdate('paused', sender);
        }
      }

      const linkPreview = options?.linkPreview != false ? undefined : false;

      let quoted: WAMessage;

      if (options?.quoted) {
        const m = options?.quoted;

        const msg = m?.message ? m : ((await this.getMessageForKey(m.key)) as WAMessage);

        if (msg) {
          quoted = msg;
        }
      }

      let messageSent: WAMessage;

      let mentions: string[];
      let contextInfo: any;

      if (isJidGroup(sender)) {
        let group;
        try {
          const cache = this.configService.get<CacheConf>('CACHE');
          if (!cache.REDIS.ENABLED && !cache.LOCAL.ENABLED) group = await this.findGroup({ groupJid: sender }, 'inner');
          else group = await this.getGroupMetadataCache(sender);
          // group = await this.findGroup({ groupJid: sender }, 'inner');
        } catch {
          throw new NotFoundException('Group not found');
        }

        if (!group) {
          throw new NotFoundException('Group not found');
        }

        if (options?.mentionsEveryOne) {
          mentions = group.participants.map((participant) => participant.id);
        } else if (options?.mentioned?.length) {
          mentions = options.mentioned.map((mention) => {
            const jid = createJid(mention);
            if (isJidGroup(jid)) {
              return null;
            }
            return jid;
          });
        }

        messageSent = await this.sendMessage(
          sender,
          message,
          mentions,
          linkPreview,
          quoted,
          null,
          group?.ephemeralDuration,
          // group?.participants,
        );
      } else {
        contextInfo = {
          mentionedJid: [],
          groupMentions: [],
          //expiration: 7776000,
          ephemeralSettingTimestamp: {
            low: Math.floor(Date.now() / 1000) - 172800,
            high: 0,
            unsigned: false,
          },
          disappearingMode: { initiator: 0 },
        };
        messageSent = await this.sendMessage(
          sender,
          message,
          mentions,
          linkPreview,
          quoted,
          null,
          undefined,
          contextInfo,
        );
      }

      if (Long.isLong(messageSent?.messageTimestamp)) {
        messageSent.messageTimestamp = messageSent.messageTimestamp?.toNumber();
      }

      const messageRaw = this.prepareMessage(messageSent);

      const isMedia =
        messageSent?.message?.imageMessage ||
        messageSent?.message?.videoMessage ||
        messageSent?.message?.stickerMessage ||
        messageSent?.message?.ptvMessage ||
        messageSent?.message?.documentMessage ||
        messageSent?.message?.documentWithCaptionMessage ||
        messageSent?.message?.ptvMessage ||
        messageSent?.message?.audioMessage;

      const isVideo = messageSent?.message?.videoMessage;

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled && !isIntegration) {
        this.chatwootService.eventWhatsapp(
          Events.SEND_MESSAGE,
          { instanceName: this.instance.name, instanceId: this.instanceId },
          messageRaw,
        );
      }

      if (this.configService.get<Openai>('OPENAI').ENABLED && messageRaw?.message?.audioMessage) {
        const openAiDefaultSettings = await this.prismaRepository.openaiSetting.findFirst({
          where: { instanceId: this.instanceId },
          include: { OpenaiCreds: true },
        });

        if (openAiDefaultSettings && openAiDefaultSettings.openaiCredsId && openAiDefaultSettings.speechToText) {
          messageRaw.message.speechToText = `[audio] ${await this.openaiService.speechToText(messageRaw, this)}`;
        }
      }

      if (this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
        const { message: msg, created } = await this.createMessageOnce(messageRaw);

        if (isMedia && created && this.configService.get<S3>('S3').ENABLE) {
          try {
            if (isVideo && !this.configService.get<S3>('S3').SAVE_VIDEO) {
              throw new Error('Video upload is disabled.');
            }

            const message: any = messageRaw;

            // Verificação adicional para garantir que há conteúdo de mídia real
            const hasRealMedia = this.hasValidMediaContent(message);

            if (!hasRealMedia) {
              this.logger.warn('Message detected as media but contains no valid media content');
            } else {
              const media = await this.getBase64FromMediaMessage({ message }, true);

              if (!media) {
                this.logger.verbose('No valid media to upload (messageContextInfo only), skipping MinIO');
                return;
              }

              const { buffer, mediaType, fileName, size } = media;

              const mimetype = mimeTypes.lookup(fileName).toString();

              const fullName = join(
                `${this.instance.id}`,
                messageRaw.key.remoteJid,
                `${messageRaw.key.id}`,
                mediaType,
                fileName,
              );

              await s3Service.uploadFile(fullName, buffer, size.fileLength?.low, { 'Content-Type': mimetype });

              await this.prismaRepository.media.create({
                data: { messageId: msg.id, instanceId: this.instanceId, type: mediaType, fileName: fullName, mimetype },
              });

              const mediaUrl = await s3Service.getObjectUrl(fullName);

              messageRaw.message.mediaUrl = mediaUrl;

              await this.prismaRepository.message.update({ where: { id: msg.id }, data: messageRaw });
            }
          } catch (error) {
            this.logger.error(['Error on upload file to minio', error?.message, error?.stack]);
          }
        }
      }

      if (this.localWebhook.enabled) {
        if (isMedia && this.localWebhook.webhookBase64) {
          try {
            const buffer = await downloadMediaMessage(
              { key: messageRaw.key, message: messageRaw?.message },
              'buffer',
              {},
              { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
            );

            if (buffer) {
              messageRaw.message.base64 = buffer.toString('base64');
            } else {
              // retry to download media
              const buffer = await downloadMediaMessage(
                { key: messageRaw.key, message: messageRaw?.message },
                'buffer',
                {},
                { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
              );

              if (buffer) {
                messageRaw.message.base64 = buffer.toString('base64');
              }
            }
          } catch (error) {
            this.logger.error(['Error converting media to base64', error?.message]);
          }
        }
      }

      this.logger.verbose(messageSent);

      this.sendDataWebhook(Events.SEND_MESSAGE, messageRaw);

      if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled && isIntegration) {
        await chatbotController.emit({
          instance: { instanceName: this.instance.name, instanceId: this.instanceId },
          remoteJid: messageRaw.key.remoteJid,
          msg: messageRaw,
          pushName: messageRaw.pushName,
          isIntegration,
        });
      }

      return messageRaw;
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  // Instance Controller
  public async sendPresence(data: SendPresenceDto) {
    try {
      const { number } = data;

      const isWA = (await this.whatsappNumber({ numbers: [number] }))?.shift();

      if (!isWA.exists && !isJidGroup(isWA.jid) && !isWA.jid.includes('@broadcast')) {
        throw new BadRequestException(isWA);
      }

      const sender = isWA.jid;

      if (data?.delay && data?.delay > 20000) {
        let remainingDelay = data?.delay;
        while (remainingDelay > 20000) {
          await this.client.presenceSubscribe(sender);

          await this.client.sendPresenceUpdate((data?.presence as WAPresence) ?? 'composing', sender);

          await delay(20000);

          await this.client.sendPresenceUpdate('paused', sender);

          remainingDelay -= 20000;
        }
        if (remainingDelay > 0) {
          await this.client.presenceSubscribe(sender);

          await this.client.sendPresenceUpdate((data?.presence as WAPresence) ?? 'composing', sender);

          await delay(remainingDelay);

          await this.client.sendPresenceUpdate('paused', sender);
        }
      } else {
        await this.client.presenceSubscribe(sender);

        await this.client.sendPresenceUpdate((data?.presence as WAPresence) ?? 'composing', sender);

        await delay(data?.delay);

        await this.client.sendPresenceUpdate('paused', sender);
      }

      return { presence: data.presence };
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  // Presence Controller
  public async setPresence(data: SetPresenceDto) {
    try {
      await this.client.sendPresenceUpdate(data.presence);

      return { presence: data.presence };
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  // Send Message Controller
  public async textMessage(data: SendTextDto, isIntegration = false) {
    const text = data.text;

    if (!text || text.trim().length === 0) {
      throw new BadRequestException('Text is required');
    }

    return await this.sendMessageWithTyping(
      data.number,
      { conversation: data.text },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
      isIntegration,
    );
  }

  public async pollMessage(data: SendPollDto) {
    return await this.sendMessageWithTyping(
      data.number,
      { poll: { name: data.name, selectableCount: data.selectableCount, values: data.values } },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        linkPreview: data?.linkPreview,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
    );
  }

  private async formatStatusMessage(status: StatusMessage) {
    if (!status.type) {
      throw new BadRequestException('Type is required');
    }

    if (!status.content) {
      throw new BadRequestException('Content is required');
    }

    if (status.allContacts) {
      const contacts = await this.prismaRepository.contact.findMany({ where: { instanceId: this.instanceId } });

      if (!contacts.length) {
        throw new BadRequestException('Contacts not found');
      }

      status.statusJidList = contacts.filter((contact) => contact.pushName).map((contact) => contact.remoteJid);
    }

    if (!status.statusJidList?.length && !status.allContacts) {
      throw new BadRequestException('StatusJidList is required');
    }

    if (status.type === 'text') {
      if (!status.backgroundColor) {
        throw new BadRequestException('Background color is required');
      }

      if (!status.font) {
        throw new BadRequestException('Font is required');
      }

      return {
        content: { text: status.content },
        option: { backgroundColor: status.backgroundColor, font: status.font, statusJidList: status.statusJidList },
      };
    }
    if (status.type === 'image') {
      return {
        content: { image: await this.mediaUrlOrBase64(status.content), caption: status.caption },
        option: { statusJidList: status.statusJidList },
      };
    }

    if (status.type === 'video') {
      return {
        content: { video: await this.mediaUrlOrBase64(status.content), caption: status.caption },
        option: { statusJidList: status.statusJidList },
      };
    }

    if (status.type === 'audio') {
      const convert = await this.processAudioMp4(status.content);
      if (Buffer.isBuffer(convert)) {
        const result = {
          content: { audio: convert, ptt: true, mimetype: 'audio/ogg; codecs=opus' },
          option: { statusJidList: status.statusJidList },
        };

        return result;
      } else {
        throw new InternalServerErrorException(convert);
      }
    }

    throw new BadRequestException('Type not found');
  }

  public async statusMessage(data: SendStatusDto, file?: any) {
    const mediaData: SendStatusDto = { ...data };

    if (file) mediaData.content = file.buffer.toString('base64');

    const status = await this.formatStatusMessage(mediaData);

    const statusSent = await this.sendMessageWithTyping('status@broadcast', { status });

    return statusSent;
  }

  private async prepareMediaMessage(mediaMessage: MediaMessage) {
    try {
      const type = mediaMessage.mediatype === 'ptv' ? 'video' : mediaMessage.mediatype;

      // Tenant-supplied URLs are downloaded here (SSRF-checked) and handed to Baileys as a Buffer.
      const fetched = isURL(mediaMessage.media) ? await this.fetchMediaUrl(mediaMessage.media) : undefined;
      const mediaBuffer = fetched ? fetched.buffer : Buffer.from(mediaMessage.media, 'base64');

      let mediaInput: any;
      if (mediaMessage.mediatype === 'image') {
        mediaInput = await sharp(mediaBuffer).jpeg().toBuffer();
        mediaMessage.fileName ??= 'image.jpg';
        mediaMessage.mimetype = 'image/jpeg';
      } else {
        mediaInput = mediaBuffer;
      }

      const prepareMedia = await prepareWAMessageMedia(
        {
          [type]: mediaInput,
        } as any,
        { upload: this.client.waUploadToServer },
      );

      const mediaType = mediaMessage.mediatype + 'Message';

      if (mediaMessage.mediatype === 'document' && !mediaMessage.fileName) {
        const regex = new RegExp(/.*\/(.+?)\./);
        const arrayMatch = regex.exec(mediaMessage.media);
        mediaMessage.fileName = arrayMatch[1];
      }

      if (mediaMessage.mediatype === 'image' && !mediaMessage.fileName) {
        mediaMessage.fileName = 'image.jpg';
      }

      if (mediaMessage.mediatype === 'video' && !mediaMessage.fileName) {
        mediaMessage.fileName = 'video.mp4';
      }

      let mimetype: string | false;

      if (mediaMessage.mimetype) {
        mimetype = mediaMessage.mimetype;
      } else {
        mimetype = mimeTypes.lookup(mediaMessage.fileName);

        if (!mimetype && fetched?.contentType) {
          mimetype = fetched.contentType;
        }
      }

      if (mediaMessage.mediatype === 'ptv') {
        prepareMedia[mediaType] = prepareMedia[type + 'Message'];
        mimetype = 'video/mp4';

        if (!prepareMedia[mediaType]) {
          throw new Error('Failed to prepare video message');
        }

        try {
          if (!mediaBuffer || mediaBuffer.length === 0) {
            throw new Error('Invalid media buffer');
          }

          const duration = await getVideoDuration(mediaBuffer);
          if (!duration || duration <= 0) {
            throw new Error('Invalid media duration');
          }

          this.logger.verbose(`Video duration: ${duration} seconds`);
          prepareMedia[mediaType].seconds = duration;
        } catch (error) {
          this.logger.error('Error getting video duration:');
          this.logger.error(error);
          throw new Error(`Failed to get video duration: ${error.message}`);
        }
      }

      if (mediaMessage?.fileName) {
        mimetype = mimeTypes.lookup(mediaMessage.fileName).toString();
        if (mimetype === 'application/mp4') {
          mimetype = 'video/mp4';
        }
      }

      prepareMedia[mediaType].caption = mediaMessage?.caption;
      prepareMedia[mediaType].mimetype = mimetype;
      prepareMedia[mediaType].fileName = mediaMessage.fileName;

      if (mediaMessage.mediatype === 'video') {
        prepareMedia[mediaType].gifPlayback = false;
      }

      return generateWAMessageFromContent(
        '',
        { [mediaType]: { ...prepareMedia[mediaType] } },
        { userJid: this.instance.wuid },
      );
    } catch (error) {
      this.logger.error(error);
      if (error?.status === 400) throw error;
      throw new InternalServerErrorException(error?.toString() || error);
    }
  }

  /** Downloads a tenant-supplied media URL through the SSRF guard, honouring the instance proxy for https. */
  private async fetchMediaUrl(url: string): Promise<SafeFetchMediaResult> {
    const proxyAgent = this.localProxy?.enabled
      ? makeProxyAgent({
          host: this.localProxy.host,
          port: this.localProxy.port,
          protocol: this.localProxy.protocol,
          username: this.localProxy.username,
          password: this.localProxy.password,
        })
      : undefined;

    try {
      return await safeFetchMedia(url, { proxyAgent });
    } catch (error) {
      if (error instanceof UnsafeMediaUrlError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  /** A URL is fetched through the SSRF guard; anything else is treated as base64 (never as a local path). */
  private async mediaUrlOrBase64(media: string): Promise<Buffer> {
    return isURL(media) ? (await this.fetchMediaUrl(media)).buffer : Buffer.from(media, 'base64');
  }

  private async convertToWebP(image: string): Promise<Buffer> {
    try {
      let imageBuffer: Buffer;

      if (isBase64(image)) {
        const base64Data = image.replace(/^data:image\/(jpeg|png|gif);base64,/, '');
        imageBuffer = Buffer.from(base64Data, 'base64');
      } else {
        const timestamp = new Date().getTime();
        const parsedURL = new URL(image);
        parsedURL.searchParams.set('timestamp', timestamp.toString());
        const url = parsedURL.toString();

        imageBuffer = (await this.fetchMediaUrl(url)).buffer;
      }

      const isAnimated = this.isAnimated(image, imageBuffer);

      if (isAnimated) {
        return await sharp(imageBuffer, { animated: true }).webp({ quality: 80 }).toBuffer();
      } else {
        return await sharp(imageBuffer).webp().toBuffer();
      }
    } catch (error) {
      this.logger.error(`Error converting image to WebP: ${error?.message ?? error}`);
      throw error;
    }
  }

  private isAnimatedWebp(buffer: Buffer): boolean {
    if (buffer.length < 12) return false;

    return buffer.indexOf(Buffer.from('ANIM')) !== -1;
  }

  private isAnimated(image: string, buffer: Buffer): boolean {
    const lowerCaseImage = image.toLowerCase();

    if (lowerCaseImage.includes('.gif')) return true;

    if (lowerCaseImage.includes('.webp')) return this.isAnimatedWebp(buffer);

    return false;
  }

  public async mediaSticker(data: SendStickerDto, file?: any) {
    const mediaData: SendStickerDto = { ...data };

    if (file) mediaData.sticker = file.buffer.toString('base64');

    const convert = data?.notConvertSticker
      ? Buffer.from(data.sticker, 'base64')
      : await this.convertToWebP(data.sticker);
    const gifPlayback = data.sticker.includes('.gif');
    const result = await this.sendMessageWithTyping(
      data.number,
      { sticker: convert, gifPlayback },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
    );

    return result;
  }

  public async mediaMessage(data: SendMediaDto, file?: any, isIntegration = false) {
    const mediaData: SendMediaDto = { ...data };

    if (file) mediaData.media = file.buffer.toString('base64');

    const generate = await this.prepareMediaMessage(mediaData);

    const mediaSent = await this.sendMessageWithTyping(
      data.number,
      { ...generate.message },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
      isIntegration,
    );

    return mediaSent;
  }

  public async ptvMessage(data: SendPtvDto, file?: any, isIntegration = false) {
    const mediaData: SendMediaDto = {
      number: data.number,
      media: data.video,
      mediatype: 'ptv',
      delay: data?.delay,
      quoted: data?.quoted,
      mentionsEveryOne: data?.mentionsEveryOne,
      mentioned: data?.mentioned,
    };

    if (file) mediaData.media = file.buffer.toString('base64');

    const generate = await this.prepareMediaMessage(mediaData);

    const mediaSent = await this.sendMessageWithTyping(
      data.number,
      { ...generate.message },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
      isIntegration,
    );

    return mediaSent;
  }

  public async processAudioMp4(audio: string) {
    const audioBuffer = await this.mediaUrlOrBase64(audio);
    const inputStream = new PassThrough();
    inputStream.end(audioBuffer);

    return new Promise<Buffer>((resolve, reject) => {
      const ffmpegProcess = spawn(ffmpegPath.path, [
        '-i',
        'pipe:0',
        '-vn',
        '-ab',
        '128k',
        '-ar',
        '44100',
        '-f',
        'mp4',
        '-movflags',
        'frag_keyframe+empty_moov',
        'pipe:1',
      ]);

      const outputChunks: Buffer[] = [];
      let stderrData = '';

      ffmpegProcess.stdout.on('data', (chunk) => {
        outputChunks.push(chunk);
      });

      ffmpegProcess.stderr.on('data', (data) => {
        stderrData += data.toString();
        this.logger.verbose(`ffmpeg stderr: ${data}`);
      });

      ffmpegProcess.on('error', (error) => {
        this.logger.error(`Error in ffmpeg process: ${error?.message ?? error}`);
        reject(error);
      });

      ffmpegProcess.on('close', (code) => {
        if (code === 0) {
          this.logger.verbose('Audio converted to mp4');
          const outputBuffer = Buffer.concat(outputChunks);
          resolve(outputBuffer);
        } else {
          this.logger.error(`ffmpeg exited with code ${code}`);
          this.logger.error(`ffmpeg stderr: ${stderrData}`);
          reject(new Error(`ffmpeg exited with code ${code}: ${stderrData}`));
        }
      });

      inputStream.pipe(ffmpegProcess.stdin);

      inputStream.on('error', (err) => {
        this.logger.error(`Error in inputStream: ${err?.message ?? err}`);
        ffmpegProcess.stdin.end();
        reject(err);
      });
    });
  }

  public async processAudio(audio: string): Promise<Buffer> {
    const audioConverterConfig = this.configService.get<AudioConverter>('AUDIO_CONVERTER');
    if (audioConverterConfig.API_URL) {
      this.logger.verbose('Using audio converter API');
      const formData = new FormData();

      if (isURL(audio)) {
        formData.append('url', audio);
      } else {
        formData.append('base64', audio);
      }

      const { data } = await axios.post(audioConverterConfig.API_URL, formData, {
        headers: { ...formData.getHeaders(), apikey: audioConverterConfig.API_KEY },
      });

      if (!data.audio) {
        throw new InternalServerErrorException('Failed to convert audio');
      }

      this.logger.verbose('Audio converted');
      return Buffer.from(data.audio, 'base64');
    } else {
      let inputAudioStream: PassThrough;

      if (isURL(audio)) {
        const timestamp = new Date().getTime();
        const parsedURL = new URL(audio);
        parsedURL.searchParams.set('timestamp', timestamp.toString());
        const url = parsedURL.toString();

        inputAudioStream = new PassThrough();
        inputAudioStream.end((await this.fetchMediaUrl(url)).buffer);
      } else {
        const audioBuffer = Buffer.from(audio, 'base64');
        inputAudioStream = new PassThrough();
        inputAudioStream.end(audioBuffer);
      }

      const isLpcm = isURL(audio) && /\.lpcm($|\?)/i.test(audio);

      return new Promise((resolve, reject) => {
        const outputAudioStream = new PassThrough();
        const chunks: Buffer[] = [];

        outputAudioStream.on('data', (chunk) => chunks.push(chunk));
        outputAudioStream.on('end', () => {
          const outputBuffer = Buffer.concat(chunks);
          resolve(outputBuffer);
        });

        outputAudioStream.on('error', (error) => {
          this.logger.error(`Error in output audio stream: ${error?.message ?? error}`);
          reject(error);
        });

        ffmpeg.setFfmpegPath(ffmpegPath.path);

        let command = ffmpeg(inputAudioStream);

        if (isLpcm) {
          this.logger.verbose('Detected LPCM input – applying raw PCM settings');
          command = command.inputFormat('s16le').inputOptions(['-ar', '24000', '-ac', '1']);
        }

        command
          .outputFormat('ogg')
          .noVideo()
          .audioCodec('libopus')
          .addOutputOptions('-avoid_negative_ts make_zero')
          .audioBitrate('128k')
          .audioFrequency(48000)
          .audioChannels(1)
          .outputOptions([
            '-write_xing',
            '0',
            '-compression_level',
            '10',
            '-application',
            'voip',
            '-fflags',
            '+bitexact',
            '-flags',
            '+bitexact',
            '-id3v2_version',
            '0',
            '-map_metadata',
            '-1',
            '-map_chapters',
            '-1',
            '-write_bext',
            '0',
          ])
          .pipe(outputAudioStream, { end: true })
          .on('error', (error) => {
            this.logger.error(`Error converting audio: ${error?.message ?? error}`);
            reject(error);
          });
      });
    }
  }

  public async audioWhatsapp(data: SendAudioDto, file?: any, isIntegration = false) {
    const mediaData: SendAudioDto = { ...data };

    if (file?.buffer) {
      mediaData.audio = file.buffer.toString('base64');
    } else if (!isURL(data.audio) && !isBase64(data.audio)) {
      this.logger.error('Invalid file or audio source');
      throw new BadRequestException('File buffer, URL, or base64 audio is required');
    }

    if (!data?.encoding && data?.encoding !== false) {
      data.encoding = true;
    }

    if (data?.encoding) {
      const convert = await this.processAudio(mediaData.audio);

      if (Buffer.isBuffer(convert)) {
        const result = this.sendMessageWithTyping<AnyMessageContent>(
          data.number,
          { audio: convert, ptt: true, mimetype: 'audio/ogg; codecs=opus' },
          { presence: 'recording', delay: data?.delay },
          isIntegration,
        );

        return result;
      } else {
        throw new InternalServerErrorException('Failed to convert audio');
      }
    }

    return await this.sendMessageWithTyping<AnyMessageContent>(
      data.number,
      {
        audio: await this.mediaUrlOrBase64(data.audio),
        ptt: true,
        mimetype: 'audio/ogg; codecs=opus',
      },
      { presence: 'recording', delay: data?.delay },
      isIntegration,
    );
  }

  private generateRandomId(length = 11) {
    const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let result = '';
    for (let i = 0; i < length; i++) {
      result += characters.charAt(Math.floor(Math.random() * characters.length));
    }
    return result;
  }

  private toJSONString(button: Button): string {
    const toString = (obj: any) => JSON.stringify(obj);

    const json = {
      call: () => toString({ display_text: button.displayText, phone_number: button.phoneNumber }),
      reply: () => toString({ display_text: button.displayText, id: button.id }),
      copy: () => toString({ display_text: button.displayText, copy_code: button.copyCode }),
      url: () => toString({ display_text: button.displayText, url: button.url, merchant_url: button.url }),
      pix: () =>
        toString({
          currency: button.currency,
          total_amount: { value: 0, offset: 100 },
          reference_id: this.generateRandomId(),
          type: 'physical-goods',
          order: {
            status: 'pending',
            subtotal: { value: 0, offset: 100 },
            order_type: 'ORDER',
            items: [
              { name: '', amount: { value: 0, offset: 100 }, quantity: 0, sale_amount: { value: 0, offset: 100 } },
            ],
          },
          payment_settings: [
            {
              type: 'pix_static_code',
              pix_static_code: {
                merchant_name: button.name,
                key: button.key,
                key_type: this.mapKeyType.get(button.keyType),
              },
            },
          ],
          share_payment_status: false,
        }),
    };

    return json[button.type]?.() || '';
  }

  private readonly mapType = new Map<TypeButton, string>([
    ['reply', 'quick_reply'],
    ['copy', 'cta_copy'],
    ['url', 'cta_url'],
    ['call', 'cta_call'],
    ['pix', 'payment_info'],
  ]);

  private readonly mapKeyType = new Map<KeyType, string>([
    ['phone', 'PHONE'],
    ['email', 'EMAIL'],
    ['cpf', 'CPF'],
    ['cnpj', 'CNPJ'],
    ['random', 'EVP'],
  ]);

  public async buttonMessage(data: SendButtonsDto) {
    if (data.buttons.length === 0) {
      throw new BadRequestException('At least one button is required');
    }

    const hasReplyButtons = data.buttons.some((btn) => btn.type === 'reply');

    const hasPixButton = data.buttons.some((btn) => btn.type === 'pix');

    const hasOtherButtons = data.buttons.some((btn) => btn.type !== 'reply' && btn.type !== 'pix');

    if (hasReplyButtons) {
      if (data.buttons.length > 3) {
        throw new BadRequestException('Maximum of 3 reply buttons allowed');
      }
      if (hasOtherButtons) {
        throw new BadRequestException('Reply buttons cannot be mixed with other button types');
      }
    }

    if (hasPixButton) {
      if (data.buttons.length > 1) {
        throw new BadRequestException('Only one PIX button is allowed');
      }
      if (hasOtherButtons) {
        throw new BadRequestException('PIX button cannot be mixed with other button types');
      }

      const message: proto.IMessage = {
        viewOnceMessage: {
          message: {
            interactiveMessage: {
              nativeFlowMessage: {
                buttons: [{ name: this.mapType.get('pix'), buttonParamsJson: this.toJSONString(data.buttons[0]) }],
                messageParamsJson: JSON.stringify({ from: 'api', templateId: v4() }),
              },
            },
          },
        },
      };

      return await this.sendMessageWithTyping(data.number, message, {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      });
    }

    const generate = await (async () => {
      if (data?.thumbnailUrl) {
        return await this.prepareMediaMessage({ mediatype: 'image', media: data.thumbnailUrl });
      }
    })();

    const buttons = data.buttons.map((value) => {
      return { name: this.mapType.get(value.type), buttonParamsJson: this.toJSONString(value) };
    });

    const message: proto.IMessage = {
      viewOnceMessage: {
        message: {
          interactiveMessage: {
            body: {
              text: (() => {
                let t = '*' + data.title + '*';
                if (data?.description) {
                  t += '\n\n';
                  t += data.description;
                  t += '\n';
                }
                return t;
              })(),
            },
            footer: { text: data?.footer },
            header: (() => {
              if (generate?.message?.imageMessage) {
                return {
                  hasMediaAttachment: !!generate.message.imageMessage,
                  imageMessage: generate.message.imageMessage,
                };
              }
            })(),
            nativeFlowMessage: {
              buttons: buttons,
              messageParamsJson: JSON.stringify({ from: 'api', templateId: v4() }),
            },
          },
        },
      },
    };

    return await this.sendMessageWithTyping(data.number, message, {
      delay: data?.delay,
      presence: 'composing',
      quoted: data?.quoted,
      mentionsEveryOne: data?.mentionsEveryOne,
      mentioned: data?.mentioned,
    });
  }

  public async locationMessage(data: SendLocationDto) {
    return await this.sendMessageWithTyping(
      data.number,
      {
        locationMessage: {
          degreesLatitude: data.latitude,
          degreesLongitude: data.longitude,
          name: data?.name,
          address: data?.address,
        },
      },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
    );
  }

  public async listMessage(data: SendListDto) {
    return await this.sendMessageWithTyping(
      data.number,
      {
        listMessage: {
          title: data.title,
          description: data.description,
          buttonText: data?.buttonText,
          footerText: data?.footerText,
          sections: data.sections,
          listType: 2,
        },
      },
      {
        delay: data?.delay,
        presence: 'composing',
        quoted: data?.quoted,
        mentionsEveryOne: data?.mentionsEveryOne,
        mentioned: data?.mentioned,
      },
    );
  }

  public async contactMessage(data: SendContactDto) {
    const message: proto.IMessage = {};

    const vcard = (contact: ContactMessage) => {
      let result = 'BEGIN:VCARD\n' + 'VERSION:3.0\n' + `N:${contact.fullName}\n` + `FN:${contact.fullName}\n`;

      if (contact.organization) {
        result += `ORG:${contact.organization};\n`;
      }

      if (contact.email) {
        result += `EMAIL:${contact.email}\n`;
      }

      if (contact.url) {
        result += `URL:${contact.url}\n`;
      }

      if (!contact.wuid) {
        contact.wuid = createJid(contact.phoneNumber);
      }

      result += `item1.TEL;waid=${contact.wuid}:${contact.phoneNumber}\n` + 'item1.X-ABLabel:Celular\n' + 'END:VCARD';

      return result;
    };

    if (data.contact.length === 1) {
      message.contactMessage = { displayName: data.contact[0].fullName, vcard: vcard(data.contact[0]) };
    } else {
      message.contactsArrayMessage = {
        displayName: `${data.contact.length} contacts`,
        contacts: data.contact.map((contact) => {
          return { displayName: contact.fullName, vcard: vcard(contact) };
        }),
      };
    }

    return await this.sendMessageWithTyping(data.number, { ...message }, {});
  }

  public async reactionMessage(data: SendReactionDto) {
    return await this.sendMessageWithTyping(data.key.remoteJid, {
      reactionMessage: { key: data.key, text: data.reaction },
    });
  }

  // Chat Controller
  public async whatsappNumber(data: WhatsAppNumberDto) {
    const jids: {
      groups: { number: string; jid: string }[];
      broadcast: { number: string; jid: string }[];
      users: { number: string; jid: string; name?: string }[];
    } = { groups: [], broadcast: [], users: [] };

    data.numbers.forEach((number) => {
      const jid = createJid(number);

      if (isJidGroup(jid)) {
        jids.groups.push({ number, jid });
      } else if (jid === 'status@broadcast') {
        jids.broadcast.push({ number, jid });
      } else {
        jids.users.push({ number, jid });
      }
    });

    const onWhatsapp: OnWhatsAppDto[] = [];

    // BROADCAST
    onWhatsapp.push(...jids.broadcast.map(({ jid, number }) => new OnWhatsAppDto(jid, false, number)));

    // GROUPS
    const groups = await Promise.all(
      jids.groups.map(async ({ jid, number }) => {
        const group = await this.findGroup({ groupJid: jid }, 'inner');

        if (!group) {
          return new OnWhatsAppDto(jid, false, number);
        }

        return new OnWhatsAppDto(group.id, true, number, group?.subject);
      }),
    );
    onWhatsapp.push(...groups);

    // USERS
    const contacts: any[] = await this.prismaRepository.contact.findMany({
      where: { instanceId: this.instanceId, remoteJid: { in: jids.users.map(({ jid }) => jid) } },
    });

    // Unified cache verification for all numbers (normal and LID)
    const numbersToVerify = jids.users.map(({ jid }) => jid.replace('+', ''));

    // Get all numbers from cache
    const cachedNumbers = await getOnWhatsappCache(numbersToVerify);

    // Separate numbers that are and are not in cache
    const cachedJids = new Set(cachedNumbers.flatMap((cached) => cached.jidOptions));
    const numbersNotInCache = numbersToVerify.filter((jid) => !cachedJids.has(jid));

    // Only call Baileys for normal numbers (@s.whatsapp.net) that are not in cache
    let verify: { jid: string; exists: boolean }[] = [];
    const normalNumbersNotInCache = numbersNotInCache.filter((jid) => !jid.includes('@lid'));

    if (normalNumbersNotInCache.length > 0) {
      this.logger.verbose(`Checking ${normalNumbersNotInCache.length} numbers via Baileys (not found in cache)`);
      verify = await this.client.onWhatsApp(...normalNumbersNotInCache);
    }

    const verifiedUsers = await Promise.all(
      jids.users.map(async (user) => {
        // Try to get from cache first (works for all: normal and LID)
        const cached = cachedNumbers.find((cached) => cached.jidOptions.includes(user.jid.replace('+', '')));

        if (cached) {
          this.logger.verbose(`Number ${user.number} found in cache`);
          return new OnWhatsAppDto(
            cached.remoteJid,
            true,
            user.number,
            contacts.find((c) => c.remoteJid === cached.remoteJid)?.pushName,
            cached.lid || (cached.remoteJid.includes('@lid') ? 'lid' : undefined),
          );
        }

        // If it's a LID number and not in cache, consider it valid
        if (user.jid.includes('@lid')) {
          return new OnWhatsAppDto(
            user.jid,
            true,
            user.number,
            contacts.find((c) => c.remoteJid === user.jid)?.pushName,
            'lid',
          );
        }

        // If not in cache and is a normal number, use Baileys verification
        let numberVerified: (typeof verify)[0] | null = null;

        // Brazilian numbers
        if (user.number.startsWith('55')) {
          const numberWithDigit =
            user.number.slice(4, 5) === '9' && user.number.length === 13
              ? user.number
              : `${user.number.slice(0, 4)}9${user.number.slice(4)}`;
          const numberWithoutDigit =
            user.number.length === 12 ? user.number : user.number.slice(0, 4) + user.number.slice(5);

          numberVerified = verify.find(
            (v) => v.jid === `${numberWithDigit}@s.whatsapp.net` || v.jid === `${numberWithoutDigit}@s.whatsapp.net`,
          );
        }

        // Mexican/Argentina numbers
        // Ref: https://faq.whatsapp.com/1294841057948784
        if (!numberVerified && (user.number.startsWith('52') || user.number.startsWith('54'))) {
          let prefix = '';
          if (user.number.startsWith('52')) {
            prefix = '1';
          }
          if (user.number.startsWith('54')) {
            prefix = '9';
          }

          const numberWithDigit =
            user.number.slice(2, 3) === prefix && user.number.length === 13
              ? user.number
              : `${user.number.slice(0, 2)}${prefix}${user.number.slice(2)}`;
          const numberWithoutDigit =
            user.number.length === 12 ? user.number : user.number.slice(0, 2) + user.number.slice(3);

          numberVerified = verify.find(
            (v) => v.jid === `${numberWithDigit}@s.whatsapp.net` || v.jid === `${numberWithoutDigit}@s.whatsapp.net`,
          );
        }

        if (!numberVerified) {
          numberVerified = verify.find((v) => v.jid === user.jid);
        }

        const numberJid = numberVerified?.jid || user.jid;

        return new OnWhatsAppDto(
          numberJid,
          !!numberVerified?.exists,
          user.number,
          contacts.find((c) => c.remoteJid === numberJid)?.pushName,
          undefined,
        );
      }),
    );

    // Combine results
    onWhatsapp.push(...verifiedUsers);

    // TODO: Salvar no cache apenas números que NÃO estavam no cache
    const numbersToCache = onWhatsapp.filter((user) => {
      if (!user.exists) return false;
      // Verifica se estava no cache usando jidOptions
      const cached = cachedNumbers?.find((cached) => cached.jidOptions.includes(user.jid.replace('+', '')));
      return !cached;
    });

    if (numbersToCache.length > 0) {
      this.logger.verbose(`Salvando ${numbersToCache.length} números no cache`);
      await saveOnWhatsappCache(
        numbersToCache.map((user) => ({
          remoteJid: user.jid,
          lid: user.lid === 'lid' ? 'lid' : undefined,
        })),
      );
    }

    return onWhatsapp;
  }

  public async markMessageAsRead(data: ReadMessageDto) {
    try {
      const keys: proto.IMessageKey[] = [];
      data.readMessages.forEach((read) => {
        if (isJidGroup(read.remoteJid) || isPnUser(read.remoteJid)) {
          keys.push({ remoteJid: read.remoteJid, fromMe: read.fromMe, id: read.id });
        }
      });
      await this.client.readMessages(keys);
      return { message: 'Read messages', read: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Read messages fail', error.toString());
    }
  }

  public async getLastMessage(number: string) {
    const where: any = { key: { remoteJid: number }, instanceId: this.instance.id };

    const messages = await this.prismaRepository.message.findMany({
      where,
      orderBy: { messageTimestamp: 'desc' },
      take: 1,
    });

    if (messages.length === 0) {
      throw new NotFoundException('Messages not found');
    }

    let lastMessage = messages.pop();

    for (const message of messages) {
      if (message.messageTimestamp >= lastMessage.messageTimestamp) {
        lastMessage = message;
      }
    }

    return lastMessage as unknown as LastMessage;
  }

  public async archiveChat(data: ArchiveChatDto) {
    try {
      let last_message = data.lastMessage;
      let number = data.chat;

      if (!last_message && number) {
        last_message = await this.getLastMessage(number);
      } else {
        last_message = data.lastMessage;
        last_message.messageTimestamp = last_message?.messageTimestamp ?? Date.now();
        number = last_message?.key?.remoteJid;
      }

      if (!last_message || Object.keys(last_message).length === 0) {
        throw new NotFoundException('Last message not found');
      }

      await this.client.chatModify({ archive: data.archive, lastMessages: [last_message] }, createJid(number));

      return { chatId: number, archived: true };
    } catch (error) {
      throw new InternalServerErrorException({
        archived: false,
        message: ['An error occurred while archiving the chat. Open a calling.', error.toString()],
      });
    }
  }

  public async markChatUnread(data: MarkChatUnreadDto) {
    try {
      let last_message = data.lastMessage;
      let number = data.chat;

      if (!last_message && number) {
        last_message = await this.getLastMessage(number);
      } else {
        last_message = data.lastMessage;
        last_message.messageTimestamp = last_message?.messageTimestamp ?? Date.now();
        number = last_message?.key?.remoteJid;
      }

      if (!last_message || Object.keys(last_message).length === 0) {
        throw new NotFoundException('Last message not found');
      }

      await this.client.chatModify({ markRead: false, lastMessages: [last_message] }, createJid(number));

      return { chatId: number, markedChatUnread: true };
    } catch (error) {
      throw new InternalServerErrorException({
        markedChatUnread: false,
        message: ['An error occurred while marked unread the chat. Open a calling.', error.toString()],
      });
    }
  }

  public async deleteMessage(del: DeleteMessage) {
    try {
      const response = await this.client.sendMessage(del.remoteJid, { delete: del });
      if (response) {
        const messageId = response.message?.protocolMessage?.key?.id;
        if (messageId) {
          const isLogicalDeleted = configService.get<Database>('DATABASE').DELETE_DATA.LOGICAL_MESSAGE_DELETE;
          let message = await this.prismaRepository.message.findFirst({
            where: { instanceId: this.instanceId, key: { path: ['id'], equals: messageId } },
          });
          if (isLogicalDeleted) {
            if (!message) return response;
            const existingKey = typeof message?.key === 'object' && message.key !== null ? message.key : {};
            message = await this.prismaRepository.message.update({
              where: { id: message.id },
              data: { key: { ...existingKey, deleted: true }, status: 'DELETED' },
            });
            if (this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
              const messageUpdate: any = {
                messageId: message.id,
                keyId: messageId,
                remoteJid: response.key.remoteJid,
                fromMe: response.key.fromMe,
                participant: response.key?.participant,
                status: 'DELETED',
                instanceId: this.instanceId,
              };
              await this.prismaRepository.messageUpdate.create({ data: messageUpdate });
            }
          } else {
            if (!message) return response;
            await this.prismaRepository.message.deleteMany({ where: { id: message.id } });
          }
          this.sendDataWebhook(Events.MESSAGES_DELETE, {
            id: message.id,
            instanceId: message.instanceId,
            key: message.key,
            messageType: message.messageType,
            status: 'DELETED',
            source: message.source,
            messageTimestamp: message.messageTimestamp,
            pushName: message.pushName,
            participant: message.participant,
            message: message.message,
          });
        }
      }

      return response;
    } catch (error) {
      throw new InternalServerErrorException('Error while deleting message for everyone', error?.toString());
    }
  }

  public async mapMediaType(mediaType) {
    const map = {
      imageMessage: 'image',
      videoMessage: 'video',
      documentMessage: 'document',
      stickerMessage: 'sticker',
      audioMessage: 'audio',
      ptvMessage: 'video',
    };
    return map[mediaType] || null;
  }

  /**
   * @param trustMessageContent internal callers pass a message they received from WhatsApp. The HTTP route
   * passes false: caller-supplied content (media URL, keys) is ignored and the message stored for this
   * instance is loaded by key instead, so a tenant cannot make the server fetch arbitrary URLs.
   */
  public async getBase64FromMediaMessage(
    data: getBase64FromMediaMessageDto,
    getBuffer = false,
    trustMessageContent = true,
  ) {
    try {
      const m = data?.message;
      const convertToMp4 = data?.convertToMp4 ?? false;

      if (!trustMessageContent) {
        if (typeof m?.key?.id !== 'string' || !m.key.id) {
          throw new BadRequestException('message.key.id is required');
        }
        const remoteJid = m.key.remoteJid as unknown;
        if (remoteJid !== undefined && remoteJid !== null && typeof remoteJid !== 'string') {
          throw new BadRequestException('message.key.remoteJid must be a string');
        }
      }

      // With key.remoteJid, only that chat's message with this id and fromMe is loaded, never another chat's that
      // shares the id (#86). Without it, the id-only lookup is kept for backwards compatibility.
      const msg = m?.message && trustMessageContent ? m : await this.getMessageForKey(m.key);

      if (!msg) {
        throw 'Message not found';
      }

      // Baileys' unwrap of the transparent wrappers (disappearing, view-once, document with caption, album item #91,
      // edited, ...); a wrapper with no inner message is kept as it is.
      msg.message = normalizeMessageContent(msg.message) ?? msg.message;

      if ('messageContextInfo' in msg.message && Object.keys(msg.message).length === 1) {
        this.logger.verbose('Message contains only messageContextInfo, skipping media processing');
        return null;
      }

      let mediaMessage: any;
      let mediaType: string;

      if (msg.message?.templateMessage) {
        const template =
          msg.message.templateMessage.hydratedTemplate || msg.message.templateMessage.hydratedFourRowTemplate;

        for (const type of TypeMediaMessage) {
          if (template[type]) {
            mediaMessage = template[type];
            mediaType = type;
            msg.message = { [type]: { ...template[type], url: template[type].staticUrl } };
            break;
          }
        }

        if (!mediaMessage) {
          throw 'Template message does not contain a supported media type';
        }
      } else {
        for (const type of TypeMediaMessage) {
          mediaMessage = msg.message[type];
          if (mediaMessage) {
            mediaType = type;
            break;
          }
        }

        if (!mediaMessage) {
          throw 'The message is not of the media type';
        }
      }

      if (typeof mediaMessage['mediaKey'] === 'object') {
        msg.message[mediaType].mediaKey = Uint8Array.from(Object.values(mediaMessage['mediaKey']));
      }

      let buffer: Buffer;

      try {
        buffer = await downloadMediaMessage(
          { key: msg?.key, message: msg?.message },
          'buffer',
          {},
          { logger: P({ level: 'error' }) as any, reuploadRequest: this.client.updateMediaMessage },
        );
      } catch {
        this.logger.error('Download Media failed, trying to retry in 5 seconds...');
        await new Promise((resolve) => setTimeout(resolve, 5000));
        const mediaType = Object.keys(msg.message).find((key) => key.endsWith('Message'));
        if (!mediaType) throw new Error('Could not determine mediaType for fallback');

        try {
          const media = await downloadContentFromMessage(
            {
              mediaKey: msg.message?.[mediaType]?.mediaKey,
              directPath: msg.message?.[mediaType]?.directPath,
              url: `https://mmg.whatsapp.net${msg?.message?.[mediaType]?.directPath}`,
            },
            await this.mapMediaType(mediaType),
            {},
          );
          const chunks = [];
          for await (const chunk of media) {
            chunks.push(chunk);
          }
          buffer = Buffer.concat(chunks);
          this.logger.info('Download Media with downloadContentFromMessage was successful!');
        } catch (fallbackErr) {
          this.logger.error('Download Media with downloadContentFromMessage also failed!');
          throw fallbackErr;
        }
      }
      const typeMessage = getContentType(msg.message);

      const ext = mimeTypes.extension(mediaMessage?.['mimetype']);
      const fileName = mediaMessage?.['fileName'] || `${msg.key.id}.${ext}` || `${v4()}.${ext}`;

      if (convertToMp4 && typeMessage === 'audioMessage') {
        try {
          const convert = await this.processAudioMp4(buffer.toString('base64'));

          if (Buffer.isBuffer(convert)) {
            const result = {
              mediaType,
              fileName,
              caption: mediaMessage['caption'],
              size: {
                fileLength: mediaMessage['fileLength'],
                height: mediaMessage['height'],
                width: mediaMessage['width'],
              },
              mimetype: 'audio/mp4',
              base64: convert.toString('base64'),
              buffer: getBuffer ? convert : null,
            };

            return result;
          }
        } catch (error) {
          this.logger.error('Error converting audio to mp4:');
          this.logger.error(error);
          throw new BadRequestException('Failed to convert audio to MP4');
        }
      }

      return {
        mediaType,
        fileName,
        caption: mediaMessage['caption'],
        size: { fileLength: mediaMessage['fileLength'], height: mediaMessage['height'], width: mediaMessage['width'] },
        mimetype: mediaMessage['mimetype'],
        base64: buffer.toString('base64'),
        buffer: getBuffer ? buffer : null,
      };
    } catch (error) {
      this.logger.error('Error processing media message:');
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  public async fetchPrivacySettings() {
    const privacy = await this.client.fetchPrivacySettings();

    return {
      readreceipts: privacy.readreceipts,
      profile: privacy.profile,
      status: privacy.status,
      online: privacy.online,
      last: privacy.last,
      groupadd: privacy.groupadd,
    };
  }

  public async updatePrivacySettings(settings: PrivacySettingDto) {
    try {
      await this.client.updateReadReceiptsPrivacy(settings.readreceipts);
      await this.client.updateProfilePicturePrivacy(settings.profile);
      await this.client.updateStatusPrivacy(settings.status);
      await this.client.updateOnlinePrivacy(settings.online);
      await this.client.updateLastSeenPrivacy(settings.last);
      await this.client.updateGroupsAddPrivacy(settings.groupadd);

      this.reloadConnection();

      return {
        update: 'success',
        data: {
          readreceipts: settings.readreceipts,
          profile: settings.profile,
          status: settings.status,
          online: settings.online,
          last: settings.last,
          groupadd: settings.groupadd,
        },
      };
    } catch (error) {
      throw new InternalServerErrorException('Error updating privacy settings', error.toString());
    }
  }

  public async fetchBusinessProfile(number: string): Promise<NumberBusiness> {
    try {
      const jid = number ? createJid(number) : this.instance.wuid;

      const profile = await this.client.getBusinessProfile(jid);

      if (!profile) {
        const info = await this.whatsappNumber({ numbers: [jid] });

        return { isBusiness: false, message: 'Not is business profile', ...info?.shift() };
      }

      return { isBusiness: true, ...profile };
    } catch (error) {
      throw new InternalServerErrorException('Error updating profile name', error.toString());
    }
  }

  public async updateProfileName(name: string) {
    try {
      await this.client.updateProfileName(name);

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error updating profile name', error.toString());
    }
  }

  public async updateProfileStatus(status: string) {
    try {
      await this.client.updateProfileStatus(status);

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error updating profile status', error.toString());
    }
  }

  public async updateProfilePicture(picture: string) {
    try {
      let pic: WAMediaUpload;
      if (isURL(picture)) {
        const timestamp = new Date().getTime();
        const parsedURL = new URL(picture);
        parsedURL.searchParams.set('timestamp', timestamp.toString());
        const url = parsedURL.toString();

        pic = (await this.fetchMediaUrl(url)).buffer;
      } else if (isBase64(picture)) {
        pic = Buffer.from(picture, 'base64');
      } else {
        throw new BadRequestException('"profilePicture" must be a url or a base64');
      }

      await this.client.updateProfilePicture(this.instance.wuid, pic);

      this.reloadConnection();

      return { update: 'success' };
    } catch (error) {
      if (error?.status === 400) throw error;
      throw new InternalServerErrorException('Error updating profile picture', error.toString());
    }
  }

  public async removeProfilePicture() {
    try {
      await this.client.removeProfilePicture(this.instance.wuid);

      this.reloadConnection();

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error removing profile picture', error.toString());
    }
  }

  public async blockUser(data: BlockUserDto) {
    try {
      const { number } = data;

      const isWA = (await this.whatsappNumber({ numbers: [number] }))?.shift();

      if (!isWA.exists && !isJidGroup(isWA.jid) && !isWA.jid.includes('@broadcast')) {
        throw new BadRequestException(isWA);
      }

      const sender = isWA.jid;

      await this.client.updateBlockStatus(sender, data.status);

      return { block: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error blocking user', error.toString());
    }
  }

  private async formatUpdateMessage(data: UpdateMessageDto) {
    try {
      if (!this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
        return data;
      }

      const msg: any = await this.getMessageForKey(data.key);

      if (msg?.messageType === 'conversation' || msg?.messageType === 'extendedTextMessage') {
        return { text: data.text };
      }

      if (msg?.messageType === 'imageMessage') {
        return { image: msg?.message?.imageMessage, caption: data.text };
      }

      if (msg?.messageType === 'videoMessage') {
        return { video: msg?.message?.videoMessage, caption: data.text };
      }

      return null;
    } catch (error) {
      this.logger.error(error);
      throw new BadRequestException(error.toString());
    }
  }

  public async updateMessage(data: UpdateMessageDto) {
    const jid = createJid(data.number);

    const options = await this.formatUpdateMessage(data);

    if (!options) {
      this.logger.error('Message not compatible');
      throw new BadRequestException('Message not compatible');
    }

    try {
      const oldMessage: any = await this.getMessageForKey(data.key);
      if (this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
        if (!oldMessage) throw new NotFoundException('Message not found');
        if (oldMessage?.key?.remoteJid !== jid) {
          throw new BadRequestException('RemoteJid does not match');
        }
        if (oldMessage?.messageTimestamp > Date.now() + 900000) {
          // 15 minutes in milliseconds
          throw new BadRequestException('Message is older than 15 minutes');
        }
      }

      const messageSent = await this.client.sendMessage(jid, { ...(options as any), edit: data.key });
      if (messageSent) {
        const editedMessage =
          messageSent?.message?.protocolMessage || messageSent?.message?.editedMessage?.message?.protocolMessage;

        if (editedMessage) {
          this.sendDataWebhook(Events.SEND_MESSAGE_UPDATE, editedMessage);
          if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled)
            this.chatwootService.eventWhatsapp(
              'send.message.update',
              { instanceName: this.instance.name, instanceId: this.instance.id },
              editedMessage,
            );

          const messageId = messageSent.message?.protocolMessage?.key?.id;
          if (messageId && this.configService.get<Database>('DATABASE').SAVE_DATA.NEW_MESSAGE) {
            let message = await this.prismaRepository.message.findFirst({
              where: { instanceId: this.instanceId, key: { path: ['id'], equals: messageId } },
            });
            if (!message) throw new NotFoundException('Message not found');

            if (!(message.key.valueOf() as any).fromMe) {
              new BadRequestException('You cannot edit others messages');
            }
            if ((message.key.valueOf() as any)?.deleted) {
              new BadRequestException('You cannot edit deleted messages');
            }

            if (oldMessage.messageType === 'conversation' || oldMessage.messageType === 'extendedTextMessage') {
              oldMessage.message.conversation = data.text;
            } else {
              oldMessage.message[oldMessage.messageType].caption = data.text;
            }
            message = await this.prismaRepository.message.update({
              where: { id: message.id },
              data: {
                message: oldMessage.message,
                status: 'EDITED',
                messageTimestamp: Math.floor(Date.now() / 1000), // Convert to int32 by dividing by 1000 to get seconds
              },
            });

            if (this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
              const messageUpdate: any = {
                messageId: message.id,
                keyId: messageId,
                remoteJid: messageSent.key.remoteJid,
                fromMe: messageSent.key.fromMe,
                participant: messageSent.key?.participant,
                status: 'EDITED',
                instanceId: this.instanceId,
              };
              await this.prismaRepository.messageUpdate.create({ data: messageUpdate });
            }
          }
        }
      }

      return messageSent;
    } catch (error) {
      this.logger.error(error);
      throw error;
    }
  }

  public async fetchLabels(): Promise<LabelDto[]> {
    const labels = await this.prismaRepository.label.findMany({ where: { instanceId: this.instanceId } });

    return labels.map((label) => ({
      color: label.color,
      name: label.name,
      id: label.labelId,
      predefinedId: label.predefinedId,
    }));
  }

  public async handleLabel(data: HandleLabelDto) {
    const whatsappContact = await this.whatsappNumber({ numbers: [data.number] });
    if (whatsappContact.length === 0) {
      throw new NotFoundException('Number not found');
    }
    const contact = whatsappContact[0];
    if (!contact.exists) {
      throw new NotFoundException('Number is not on WhatsApp');
    }

    try {
      if (data.action === 'add') {
        await this.client.addChatLabel(contact.jid, data.labelId);
        await this.addLabel(data.labelId, this.instanceId, contact.jid);

        return { numberJid: contact.jid, labelId: data.labelId, add: true };
      }
      if (data.action === 'remove') {
        await this.client.removeChatLabel(contact.jid, data.labelId);
        await this.removeLabel(data.labelId, this.instanceId, contact.jid);

        return { numberJid: contact.jid, labelId: data.labelId, remove: true };
      }
    } catch (error) {
      throw new BadRequestException(`Unable to ${data.action} label to chat`, error.toString());
    }
  }

  // Group
  private async updateGroupMetadataCache(groupJid: string) {
    try {
      const meta = await this.client.groupMetadata(groupJid);

      const cacheConf = this.configService.get<CacheConf>('CACHE');

      if ((cacheConf?.REDIS?.ENABLED && cacheConf?.REDIS?.URI !== '') || cacheConf?.LOCAL?.ENABLED) {
        this.logger.verbose(`Updating cache for group: ${groupJid}`);
        await groupMetadataCache.set(groupJid, { timestamp: Date.now(), data: meta });
      }

      return meta;
    } catch (error) {
      this.logGroupQueryFailure(error, groupJid, 'metadata');
      return null;
    }
  }

  /**
   * A refused or unknown group is expected (WhatsApp answers `forbidden` once the account has left), so it is a
   * one-line warning; anything else is logged in full. See `groupQueryFailureOf`.
   */
  private logGroupQueryFailure(error: unknown, groupJid: string, what: string) {
    const failure = groupQueryFailureOf(error);
    if (failure === 'forbidden') {
      this.logger.warn(`Group ${what} for ${groupJid}: refused by WhatsApp, this account is not a participant`);
    } else if (failure === 'not-found') {
      this.logger.warn(`Group ${what} for ${groupJid}: group not found`);
    } else {
      this.logger.error(error);
    }
    return failure;
  }

  /**
   * Answers a failed group query with 403 / 404, or 500 with a `reason` from a fixed set (`rate-overlimit`,
   * `connection-closed`, `timed-out`, `unknown`), without putting the error's text in the response.
   */
  private throwGroupQueryFailure(error: unknown, groupJid: string, what: string): never {
    const failure = this.logGroupQueryFailure(error, groupJid, what);
    if (failure === 'forbidden') {
      throw new ForbiddenException(`This account is not a participant of group "${groupJid}"`);
    }
    if (failure === 'not-found') {
      throw new NotFoundException(`Group "${groupJid}" not found`);
    }
    throw new InternalServerErrorWithReasonException(failure, `Error fetching group ${what}`);
  }

  private getGroupMetadataCache = async (groupJid: string) => {
    if (!isJidGroup(groupJid)) return null;

    const cacheConf = this.configService.get<CacheConf>('CACHE');

    if ((cacheConf?.REDIS?.ENABLED && cacheConf?.REDIS?.URI !== '') || cacheConf?.LOCAL?.ENABLED) {
      if (await groupMetadataCache?.has(groupJid)) {
        this.logger.verbose(`Cache request for group: ${groupJid}`);
        const meta = await groupMetadataCache.get(groupJid);

        if (Date.now() - meta.timestamp > 3600000) {
          await this.updateGroupMetadataCache(groupJid);
        }

        return meta.data;
      }

      this.logger.verbose(`Cache request for group: ${groupJid} - not found`);
      return await this.updateGroupMetadataCache(groupJid);
    }

    return await this.findGroup({ groupJid }, 'inner');
  };

  public async createGroup(create: CreateGroupDto) {
    try {
      const participants = (await this.whatsappNumber({ numbers: create.participants }))
        .filter((participant) => participant.exists)
        .map((participant) => participant.jid);
      const { id } = await this.client.groupCreate(create.subject, participants);

      if (create?.description) {
        await this.client.groupUpdateDescription(id, create.description);
      }

      if (create?.promoteParticipants) {
        await this.updateGParticipant({ groupJid: id, action: 'promote', participants: participants });
      }

      const group = await this.client.groupMetadata(id);

      return group;
    } catch (error) {
      this.logger.error(error);
      throw new InternalServerErrorException('Error creating group', error.toString());
    }
  }

  public async updateGroupPicture(picture: GroupPictureDto) {
    try {
      let pic: WAMediaUpload;
      if (isURL(picture.image)) {
        const timestamp = new Date().getTime();
        const parsedURL = new URL(picture.image);
        parsedURL.searchParams.set('timestamp', timestamp.toString());
        const url = parsedURL.toString();

        pic = (await this.fetchMediaUrl(url)).buffer;
      } else if (isBase64(picture.image)) {
        pic = Buffer.from(picture.image, 'base64');
      } else {
        throw new BadRequestException('"profilePicture" must be a url or a base64');
      }
      await this.client.updateProfilePicture(picture.groupJid, pic);

      return { update: 'success' };
    } catch (error) {
      if (error?.status === 400) throw error;
      throw new InternalServerErrorException('Error update group picture', error.toString());
    }
  }

  public async updateGroupSubject(data: GroupSubjectDto) {
    try {
      await this.client.groupUpdateSubject(data.groupJid, data.subject);

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error updating group subject', error.toString());
    }
  }

  public async updateGroupDescription(data: GroupDescriptionDto) {
    try {
      await this.client.groupUpdateDescription(data.groupJid, data.description);

      return { update: 'success' };
    } catch (error) {
      throw new InternalServerErrorException('Error updating group description', error.toString());
    }
  }

  public async findGroup(id: GroupJid, reply: 'inner' | 'out' = 'out') {
    try {
      const group = await this.client.groupMetadata(id.groupJid);

      if (!group) {
        this.logger.error('Group not found');
        return null;
      }

      const picture = await this.profilePicture(group.id);

      return {
        id: group.id,
        subject: group.subject,
        subjectOwner: group.subjectOwner,
        subjectTime: group.subjectTime,
        pictureUrl: picture.profilePictureUrl,
        size: group.participants.length,
        creation: group.creation,
        owner: group.owner,
        desc: group.desc,
        descId: group.descId,
        restrict: group.restrict,
        announce: group.announce,
        participants: group.participants,
        isCommunity: group.isCommunity,
        isCommunityAnnounce: group.isCommunityAnnounce,
        linkedParent: group.linkedParent,
      };
    } catch (error) {
      if (reply === 'inner') {
        return;
      }
      this.throwGroupQueryFailure(error, id.groupJid, 'info');
    }
  }

  /**
   * Resolves LIDs to phone numbers and phone numbers to LIDs from Baileys' own per-instance mapping
   * (signalRepository.lidMapping), see #12. Results are keyed by the value the caller sent; unknown entries are null.
   * Never falls back to IsOnWhatsapp, which is shared by every instance on the server.
   */
  public async getLidMapping(data: LidMappingDto) {
    const lids = Array.isArray(data?.lids) ? data.lids : [];
    const pns = Array.isArray(data?.pns) ? data.pns : [];

    if (lids.length + pns.length === 0) {
      throw new BadRequestException('Pass "lids" and/or "pns"');
    }
    if (lids.length + pns.length > LID_MAPPING_MAX_ENTRIES) {
      throw new BadRequestException(`At most ${LID_MAPPING_MAX_ENTRIES} entries per request ("lids" + "pns")`);
    }

    const lidMapping = this.client?.signalRepository?.lidMapping;
    if (!lidMapping) {
      throw new BadRequestException(
        `Instance "${this.instance.name}" has no WhatsApp session loaded; connect it first`,
      );
    }
    // Unknown phone numbers are looked up on WhatsApp (USync), which needs a live connection. LIDs are local.
    if (pns.length > 0 && this.stateConnection?.state !== 'open') {
      throw new BadRequestException(
        `Instance "${this.instance.name}" is not connected; phone-number lookups need an open connection`,
      );
    }

    const lidInputs = lids.map((value) => [value, normalizeLidMappingJid(value, 'lid')] as const);
    const pnInputs = pns.map((value) => [value, normalizeLidMappingJid(value, 'pn')] as const);
    const unique = (values: (string | null)[]) => [...new Set(values.filter(Boolean))];

    const lidQueries = unique(lidInputs.map(([, jid]) => jid));
    const pnQueries = unique(pnInputs.map(([, jid]) => jid));

    const [lidPairs, pnPairs] = await Promise.all([
      lidQueries.length > 0 ? lidMapping.getPNsForLIDs(lidQueries) : Promise.resolve(null),
      pnQueries.length > 0 ? lidMapping.getLIDsForPNs(pnQueries) : Promise.resolve(null),
    ]);

    const pnByLid = new Map((lidPairs ?? []).map((pair) => [jidNormalizedUser(pair.lid), jidNormalizedUser(pair.pn)]));
    const lidByPn = new Map((pnPairs ?? []).map((pair) => [jidNormalizedUser(pair.pn), jidNormalizedUser(pair.lid)]));

    return {
      lids: Object.fromEntries(lidInputs.map(([input, jid]) => [input, (jid && pnByLid.get(jid)) || null])),
      pns: Object.fromEntries(pnInputs.map(([input, jid]) => [input, (jid && lidByPn.get(jid)) || null])),
    };
  }

  public async fetchAllGroups(getParticipants: GetParticipant) {
    const fetch = Object.values(await this?.client?.groupFetchAllParticipating());

    let groups = [];
    for (const group of fetch) {
      const picture = await this.profilePicture(group.id);

      const result = {
        id: group.id,
        subject: group.subject,
        subjectOwner: group.subjectOwner,
        subjectTime: group.subjectTime,
        pictureUrl: picture?.profilePictureUrl,
        size: group.participants.length,
        creation: group.creation,
        owner: group.owner,
        desc: group.desc,
        descId: group.descId,
        restrict: group.restrict,
        announce: group.announce,
        isCommunity: group.isCommunity,
        isCommunityAnnounce: group.isCommunityAnnounce,
        linkedParent: group.linkedParent,
      };

      if (getParticipants.getParticipants == 'true') {
        result['participants'] = group.participants;
      }

      groups = [...groups, result];
    }

    return groups;
  }

  public async inviteCode(id: GroupJid) {
    try {
      const code = await this.client.groupInviteCode(id.groupJid);
      return { inviteUrl: `https://chat.whatsapp.com/${code}`, inviteCode: code };
    } catch (error) {
      throw new NotFoundException('No invite code', error.toString());
    }
  }

  public async inviteInfo(id: GroupInvite) {
    try {
      return await this.client.groupGetInviteInfo(id.inviteCode);
    } catch {
      throw new NotFoundException('No invite info', id.inviteCode);
    }
  }

  public async sendInvite(id: GroupSendInvite) {
    try {
      const inviteCode = await this.inviteCode({ groupJid: id.groupJid });

      const inviteUrl = inviteCode.inviteUrl;

      const numbers = id.numbers.map((number) => createJid(number));
      const description = id.description ?? '';

      const msg = `${description}\n\n${inviteUrl}`;

      const message = { conversation: msg };

      for await (const number of numbers) {
        await this.sendMessageWithTyping(number, message);
      }

      return { send: true, inviteUrl };
    } catch {
      throw new NotFoundException('No send invite');
    }
  }

  public async acceptInviteCode(id: AcceptGroupInvite) {
    try {
      const groupJid = await this.client.groupAcceptInvite(id.inviteCode);
      return { accepted: true, groupJid: groupJid };
    } catch (error) {
      throw new NotFoundException('Accept invite error', error.toString());
    }
  }

  public async revokeInviteCode(id: GroupJid) {
    try {
      const inviteCode = await this.client.groupRevokeInvite(id.groupJid);
      return { revoked: true, inviteCode };
    } catch (error) {
      throw new NotFoundException('Revoke error', error.toString());
    }
  }

  public async findParticipants(id: GroupJid) {
    try {
      const participants = (await this.client.groupMetadata(id.groupJid)).participants;
      const contacts = await this.prismaRepository.contact.findMany({
        where: { instanceId: this.instanceId, remoteJid: { in: participants.map((p) => p.id) } },
      });
      const parsedParticipants = participants.map((participant) => {
        const contact = contacts.find((c) => c.remoteJid === participant.id);
        return {
          ...participant,
          name: participant.name ?? contact?.pushName,
          imgUrl: participant.imgUrl ?? contact?.profilePicUrl,
        };
      });

      const usersContacts = parsedParticipants.filter((c) => c.id.includes('@s.whatsapp'));
      if (usersContacts) {
        await saveOnWhatsappCache(usersContacts.map((c) => ({ remoteJid: c.id })));
      }

      return { participants: parsedParticipants };
    } catch (error) {
      this.throwGroupQueryFailure(error, id.groupJid, 'participants');
    }
  }

  public async updateGParticipant(update: GroupUpdateParticipantDto) {
    try {
      const participants = update.participants.map((p) => createJid(p));
      const updateParticipants = await this.client.groupParticipantsUpdate(
        update.groupJid,
        participants,
        update.action,
      );
      return { updateParticipants: updateParticipants };
    } catch (error) {
      throw new BadRequestException('Error updating participants', error.toString());
    }
  }

  public async updateGSetting(update: GroupUpdateSettingDto) {
    try {
      const updateSetting = await this.client.groupSettingUpdate(update.groupJid, update.action);
      return { updateSetting: updateSetting };
    } catch (error) {
      throw new BadRequestException('Error updating setting', error.toString());
    }
  }

  public async toggleEphemeral(update: GroupToggleEphemeralDto) {
    try {
      await this.client.groupToggleEphemeral(update.groupJid, update.expiration);
      return { success: true };
    } catch (error) {
      throw new BadRequestException('Error updating setting', error.toString());
    }
  }

  public async leaveGroup(id: GroupJid) {
    try {
      await this.client.groupLeave(id.groupJid);
      return { groupJid: id.groupJid, leave: true };
    } catch (error) {
      throw new BadRequestException('Unable to leave the group', error.toString());
    }
  }

  public async templateMessage() {
    throw new Error('Method not available in the Baileys service');
  }

  private deserializeMessageBuffers(obj: any): any {
    if (obj === null || obj === undefined) {
      return obj;
    }

    if (typeof obj === 'object' && !Array.isArray(obj) && !Buffer.isBuffer(obj)) {
      const keys = Object.keys(obj);
      const isIndexedObject = keys.every((key) => !isNaN(Number(key)));

      if (isIndexedObject && keys.length > 0) {
        const values = keys.sort((a, b) => Number(a) - Number(b)).map((key) => obj[key]);
        return new Uint8Array(values);
      }
    }

    // Is Buffer?, converter to Uint8Array
    if (Buffer.isBuffer(obj)) {
      return new Uint8Array(obj);
    }

    // Process arrays recursively
    if (Array.isArray(obj)) {
      return obj.map((item) => this.deserializeMessageBuffers(item));
    }

    // Process objects recursively
    if (typeof obj === 'object') {
      const converted: any = {};
      for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          converted[key] = this.deserializeMessageBuffers(obj[key]);
        }
      }
      return converted;
    }

    return obj;
  }

  /**
   * Inserts a message row. "Message" has a unique index on (instanceId, remoteJid, key id, fromMe) (see #9), so a
   * message that is already stored (history sync racing a live upsert, a redelivery) returns the stored row instead
   * of failing the whole batch.
   */
  private async createMessageOnce(data: any): Promise<{ message: Message; created: boolean }> {
    const result = await this.insertMessageOnce(data);
    await this.replayHeldMessageUpdates(data?.key);
    return result;
  }

  /**
   * Applies the updates that arrived before this sent message was stored, typically its server ack (see #67). A
   * failure here is logged and never fails the insert that triggered it.
   */
  private async replayHeldMessageUpdates(key?: { id?: string; fromMe?: boolean }): Promise<void> {
    if (!key?.fromMe || !key.id) {
      return;
    }

    const held = this.pendingMessageUpdates.release(key.id);
    if (!held.length) {
      return;
    }

    try {
      this.logger.info(`Applying ${held.length} update(s) that arrived before message ${key.id} was stored`);
      await this.messageHandle['messages.update'](held, this.localSettings, true);
    } catch (error) {
      this.logger.error({ localError: 'replayHeldMessageUpdates', keyId: key.id, error: error?.message ?? error });
    }
  }

  private async insertMessageOnce(data: any): Promise<{ message: Message; created: boolean }> {
    const key = (data?.key ?? {}) as { id?: string; remoteJid?: string; fromMe?: boolean };
    // Typed loosely: createManyAndReturn exists only in a client generated for PostgreSQL.
    const messages = this.prismaRepository.message as unknown as {
      createManyAndReturn: (args: { data: any[]; skipDuplicates: boolean }) => Promise<Message[]>;
    };
    const postgres = ['postgresql', 'psql_bouncer'].includes(this.configService.get<Database>('DATABASE').PROVIDER);

    const result = await insertUnlessStored<Message>({
      // ON CONFLICT DO NOTHING: a duplicate is an empty result, not an ERROR in the Postgres log (#61).
      insertSkippingDuplicate: postgres
        ? () => messages.createManyAndReturn({ data: [data], skipDuplicates: true })
        : undefined,
      insert: () => this.prismaRepository.message.create({ data }),
      // The row that holds the unique key: its exact remoteJid, not the LID/PN alternate.
      findStored: async () =>
        (
          (await this.prismaRepository.$queryRaw(
            fullKeyQuery(this.instanceId, { remoteJid: key.remoteJid, id: key.id, fromMe: key.fromMe }),
          )) as Message[]
        )[0],
    });

    if (!result.created) {
      this.logger.verbose(`Message ${key.id} already stored, skipping duplicate insert`);
    }
    return result;
  }

  /**
   * Applies an inbound protocol message (edit / revoke) to the stored row it points at (see #25).
   *
   * - Only MESSAGE_EDIT changes content, and only when it comes from the original message's author. Anyone who can
   *   message the account could otherwise craft an "edit" with the id of any stored message and replace its text.
   * - REVOKE (delete for everyone; also an absent type) marks the row DELETED. It never marks it EDITED, and the
   *   content is kept. messages.update still sends the delete webhook and writes its MessageUpdate row.
   * - Any other protocol type (ephemeral settings, ...) leaves stored rows alone.
   *
   * The target is looked up in the chat the protocol message arrived in, using the outer key's chat and fromMe. That
   * is how Baileys resolves it: the inner key is from the sender's perspective.
   */
  private async applyInboundProtocolMessage(
    received: proto.IWebMessageInfo,
    protocolMsg: proto.Message.IProtocolMessage,
  ): Promise<'edited' | 'deleted' | 'rejected' | 'not_found' | 'ignored'> {
    const { MESSAGE_EDIT, REVOKE } = proto.Message.ProtocolMessage.Type;
    const type = protocolMsg.type ?? REVOKE;
    const targetId = protocolMsg.key?.id;

    if ((type !== MESSAGE_EDIT && type !== REVOKE) || !targetId || !received?.key) {
      return 'ignored';
    }

    const target = await this.getMessageByFullKey({ ...received.key, id: targetId });
    if (!target) {
      return 'not_found';
    }

    if (type === MESSAGE_EDIT && !isSameAuthor(target.key as ExtendedIMessageKey, received)) {
      this.logger.warn(
        `Rejected edit of message ${targetId}: sender ${JSON.stringify(received.key)} is not the author of ` +
          `${JSON.stringify(target.key)}`,
      );
      return 'rejected';
    }

    if (received.key.id) {
      await this.baileysCache.set(`protocol_${received.key.id}`, targetId, 60 * 60 * 24);
    }

    if (type === REVOKE) {
      const existingKey = typeof target.key === 'object' && target.key !== null ? target.key : {};
      await this.prismaRepository.message.update({
        where: { id: target.id },
        data: { key: { ...(existingKey as object), deleted: true }, status: 'DELETED' },
      });
      return 'deleted';
    }

    const editedMessageTimestamp = Long.isLong(received?.messageTimestamp)
      ? Math.floor(received.messageTimestamp.toNumber())
      : Math.floor(received?.messageTimestamp as number);

    await this.prismaRepository.message.update({
      where: { id: target.id },
      data: {
        message: protocolMsg.editedMessage as any,
        messageTimestamp: editedMessageTimestamp,
        status: 'EDITED',
      },
    });
    await this.prismaRepository.messageUpdate.create({
      data: {
        fromMe: !!received.key.fromMe,
        keyId: targetId,
        remoteJid: received.key.remoteJid,
        status: 'EDITED',
        instanceId: this.instanceId,
        messageId: target.id,
      },
    });

    return 'edited';
  }

  private prepareMessage(message: proto.IWebMessageInfo): any {
    const contentType = getContentType(message.message);
    const contentMsg = message?.message[contentType] as any;

    const messageRaw = {
      key: message.key, // Save key exactly as it comes from Baileys
      // "Message".pushName is VARCHAR(100), and Postgres refuses NUL in it and in the jsonb columns (see #60).
      pushName:
        cleanContactName(
          message.pushName ||
            (message.key.fromMe
              ? 'Você'
              : message?.participant || (message.key?.participant ? message.key.participant.split('@')[0] : null)),
        ) ?? null,
      status: status[message.status],
      message: stripNul(this.deserializeMessageBuffers({ ...message.message })),
      contextInfo: stripNul(this.deserializeMessageBuffers(contentMsg?.contextInfo)),
      messageType: contentType || 'unknown',
      messageTimestamp: Long.isLong(message.messageTimestamp)
        ? message.messageTimestamp.toNumber()
        : (message.messageTimestamp as number),
      instanceId: this.instanceId,
      source: getDevice(message.key.id),
    };

    if (!messageRaw.status && message.key.fromMe === false) {
      messageRaw.status = status[3]; // DELIVERED MESSAGE
    }

    if (messageRaw.message.extendedTextMessage) {
      messageRaw.messageType = 'conversation';
      messageRaw.message.conversation = messageRaw.message.extendedTextMessage.text;
      delete messageRaw.message.extendedTextMessage;
    }

    if (messageRaw.message.documentWithCaptionMessage) {
      messageRaw.messageType = 'documentMessage';
      messageRaw.message.documentMessage = messageRaw.message.documentWithCaptionMessage.message.documentMessage;
      delete messageRaw.message.documentWithCaptionMessage;
    }

    const quotedMessage = messageRaw?.contextInfo?.quotedMessage;
    if (quotedMessage) {
      if (quotedMessage.extendedTextMessage) {
        quotedMessage.conversation = quotedMessage.extendedTextMessage.text;
        delete quotedMessage.extendedTextMessage;
      }

      if (quotedMessage.documentWithCaptionMessage) {
        quotedMessage.documentMessage = quotedMessage.documentWithCaptionMessage.message.documentMessage;
        delete quotedMessage.documentWithCaptionMessage;
      }
    }

    return messageRaw;
  }

  private async syncChatwootLostMessages() {
    if (this.configService.get<Chatwoot>('CHATWOOT').ENABLED && this.localChatwoot?.enabled) {
      const chatwootConfig = await this.findChatwoot();
      const prepare = (message: any) => this.prepareMessage(message);
      this.chatwootService.syncLostMessages({ instanceName: this.instance.name }, chatwootConfig, prepare);

      // Generate ID for this cron task and store in cache
      const cronId = cuid();
      const cronKey = `chatwoot:syncLostMessages`;
      await this.chatwootService.getCache()?.hSet(cronKey, this.instance.name, cronId);

      const task = cron.schedule('0,30 * * * *', async () => {
        // Check ID before executing (only if cache is available)
        const cache = this.chatwootService.getCache();
        if (cache) {
          const storedId = await cache.hGet(cronKey, this.instance.name);
          if (storedId && storedId !== cronId) {
            this.logger.info(`Stopping syncChatwootLostMessages cron - ID mismatch: ${cronId} vs ${storedId}`);
            task.stop();
            return;
          }
        }
        this.chatwootService.syncLostMessages({ instanceName: this.instance.name }, chatwootConfig, prepare);
      });
      task.start();
    }
  }

  private async updateMessagesReadedByTimestamp(remoteJid: string, timestamp?: number): Promise<number> {
    if (timestamp === undefined || timestamp === null) return 0;

    // Use raw SQL to avoid JSON path issues
    const result = await this.prismaRepository.$executeRaw`
      UPDATE "Message"
      SET "status" = ${status[4]}
      WHERE "instanceId" = ${this.instanceId}
      AND "key"->>'remoteJid' = ${remoteJid}
      AND ("key"->>'fromMe')::boolean = false
      AND "messageTimestamp" <= ${timestamp}
      AND ("status" IS NULL OR "status" = ${status[3]})
    `;

    if (result) {
      if (result > 0) {
        this.updateChatUnreadMessages(remoteJid);
      }

      return result;
    }

    return 0;
  }

  private async updateChatUnreadMessages(remoteJid: string): Promise<number> {
    const [chat, unreadMessages] = await Promise.all([
      this.prismaRepository.chat.findFirst({ where: { instanceId: this.instanceId, remoteJid } }),
      // Use raw SQL to avoid JSON path issues
      this.prismaRepository.$queryRaw`
        SELECT COUNT(*)::int as count FROM "Message"
        WHERE "instanceId" = ${this.instanceId}
        AND "key"->>'remoteJid' = ${remoteJid}
        AND ("key"->>'fromMe')::boolean = false
        AND "status" = ${status[3]}
      `.then((result: any[]) => result[0]?.count || 0),
    ]);

    if (chat && chat.unreadMessages !== unreadMessages) {
      await this.prismaRepository.chat.update({ where: { id: chat.id }, data: { unreadMessages } });
    }

    return unreadMessages;
  }
  /**
   * Chat state carried by a Baileys chat update or a history-sync Conversation (see #1). Only fields the update
   * carries are returned: app-state updates are partial (an archive action has only `archived`, a pin only `pinned`).
   */
  private chatStateFrom(chat: Partial<proto.IConversation>): ChatState {
    const state: ChatState = {};

    if (chat.archived !== undefined && chat.archived !== null) {
      state.archived = !!chat.archived;
    }
    if (chat.pinned !== undefined) {
      // pin timestamp, or null/0 when unpinned
      state.pinned = !!chat.pinned;
    }
    if (chat.muteEndTime !== undefined) {
      let end =
        chat.muteEndTime === null
          ? 0
          : Long.isLong(chat.muteEndTime)
            ? chat.muteEndTime.toNumber()
            : Number(chat.muteEndTime);
      if (!Number.isSafeInteger(end) || end < -1) {
        end = -1; // muted forever (sent as -1 / max uint64)
      }
      state.muteEndTime = end ? end : null;
    }
    if (chat.markedAsUnread !== undefined && chat.markedAsUnread !== null) {
      state.markedAsUnread = !!chat.markedAsUnread;
    }
    if (chat.unreadCount === -1) {
      state.markedAsUnread = true;
    } else if (chat.unreadCount === 0) {
      state.markedAsUnread = false;
    }

    return state;
  }

  /**
   * Unread counts to apply after a history batch (see #24). History messages arrive without a status and are stored
   * as DELIVERY_ACK (unread), so every chat the batch inserted incoming messages for must be aligned with WhatsApp's
   * own count: the batch's Conversation.unreadCount when present, else the chat's stored counter (from an earlier
   * batch), else 0. Without this, imported chats counted thousands of unread messages and every new message recounted
   * all of them.
   */
  private async historyUnreadTargets(batchCounts: Map<string, number>, messages: { key?: any }[]) {
    const counts = new Map(batchCounts);
    const missing = [
      ...new Set(
        messages
          .filter((message) => message?.key?.remoteJid && !message.key.fromMe)
          .map((message) => message.key.remoteJid as string),
      ),
    ].filter((remoteJid) => !counts.has(remoteJid));

    if (missing.length > 0) {
      const stored = await this.prismaRepository.chat.findMany({
        where: { instanceId: this.instanceId, remoteJid: { in: missing } },
        select: { remoteJid: true, unreadMessages: true },
      });
      const storedCounts = new Map(stored.map((chat) => [chat.remoteJid, chat.unreadMessages]));
      for (const remoteJid of missing) {
        counts.set(remoteJid, storedCounts.get(remoteJid) ?? 0);
      }
    }

    return counts;
  }

  /** Writes synced chat state onto chats that already exist, in batched transactions. */
  private async refreshChatStates(chats: { remoteJid: string; state: ChatState }[]) {
    const updates = chats.filter((chat) => Object.keys(chat.state).length > 0);
    for (let i = 0; i < updates.length; i += 200) {
      await this.prismaRepository.$transaction(
        updates.slice(i, i + 200).map((chat) =>
          this.prismaRepository.chat.updateMany({
            where: { instanceId: this.instanceId, remoteJid: chat.remoteJid },
            data: chat.state,
          }),
        ),
      );
    }
  }

  /**
   * Applies unread counts that come from WhatsApp itself: 0 when the chat is read on the phone, and
   * Conversation.unreadCount from history sync (see #1). They're authoritative, so the chat's counter is set to them
   * and incoming messages still at DELIVERY_ACK beyond the newest N are marked READ. The status-based recount
   * (updateChatUnreadMessages) then agrees with WhatsApp instead of drifting.
   */
  private async applyWhatsAppUnreadCounts(counts: Map<string, number>) {
    if (!counts || counts.size === 0) {
      return;
    }

    const remoteJids = [...counts.keys()];
    const unread = remoteJids.map((remoteJid) => Math.max(0, counts.get(remoteJid) ?? 0));

    await this.prismaRepository.$executeRaw`
      UPDATE "Message" AS m
      SET "status" = ${status[4]}
      FROM (
        SELECT
          msg."id",
          row_number() OVER (PARTITION BY msg."key"->>'remoteJid' ORDER BY msg."messageTimestamp" DESC) AS rn,
          t.n
        FROM "Message" AS msg
        JOIN unnest(${remoteJids}::text[], ${unread}::int[]) AS t(jid, n) ON msg."key"->>'remoteJid' = t.jid
        WHERE msg."instanceId" = ${this.instanceId}
        AND (msg."key"->>'fromMe')::boolean = false
        AND msg."status" = ${status[3]}
      ) AS ranked
      WHERE m."id" = ranked."id" AND ranked.rn > ranked.n
    `;

    await this.prismaRepository.$executeRaw`
      UPDATE "Chat" AS c
      SET "unreadMessages" = t.n
      FROM unnest(${remoteJids}::text[], ${unread}::int[]) AS t(jid, n)
      WHERE c."instanceId" = ${this.instanceId} AND c."remoteJid" = t.jid
    `;
  }

  private async addLabel(labelId: string, instanceId: string, chatId: string) {
    const id = cuid();

    await this.prismaRepository.$executeRawUnsafe(
      `INSERT INTO "Chat" ("id", "instanceId", "remoteJid", "labels", "createdAt", "updatedAt")
       VALUES ($4, $2, $3, to_jsonb(ARRAY[$1]::text[]), NOW(), NOW()) ON CONFLICT ("instanceId", "remoteJid")
     DO
      UPDATE
          SET "labels" = (
          SELECT to_jsonb(array_agg(DISTINCT elem))
          FROM (
          SELECT jsonb_array_elements_text("Chat"."labels") AS elem
          UNION
          SELECT $1::text AS elem
          ) sub
          ),
          "updatedAt" = NOW();`,
      labelId,
      instanceId,
      chatId,
      id,
    );
  }

  private async removeLabel(labelId: string, instanceId: string, chatId: string) {
    const id = cuid();

    await this.prismaRepository.$executeRawUnsafe(
      `INSERT INTO "Chat" ("id", "instanceId", "remoteJid", "labels", "createdAt", "updatedAt")
       VALUES ($4, $2, $3, '[]'::jsonb, NOW(), NOW()) ON CONFLICT ("instanceId", "remoteJid")
     DO
      UPDATE
          SET "labels" = COALESCE (
          (
          SELECT jsonb_agg(elem)
          FROM jsonb_array_elements_text("Chat"."labels") AS elem
          WHERE elem <> $1
          ),
          '[]'::jsonb
          ),
          "updatedAt" = NOW();`,
      labelId,
      instanceId,
      chatId,
      id,
    );
  }

  public async baileysOnWhatsapp(jid: string) {
    const response = await this.client.onWhatsApp(jid);

    return response;
  }

  public async baileysProfilePictureUrl(jid: string, type: 'image' | 'preview', timeoutMs: number) {
    const response = await this.client.profilePictureUrl(jid, type, timeoutMs);

    return response;
  }

  public async baileysAssertSessions(jids: string[]) {
    const response = await this.client.assertSessions(jids);

    return response;
  }

  public async baileysCreateParticipantNodes(jids: string[], message: proto.IMessage, extraAttrs: any) {
    const response = await this.client.createParticipantNodes(jids, message, extraAttrs);

    const convertedResponse = {
      ...response,
      nodes: response.nodes.map((node: any) => ({
        ...node,
        content: node.content?.map((c: any) => ({
          ...c,
          content: c.content instanceof Uint8Array ? Buffer.from(c.content).toString('base64') : c.content,
        })),
      })),
    };

    return convertedResponse;
  }

  public async baileysSendNode(stanza: any) {
    this.logger.verbose(`stanza: ${JSON.stringify(stanza)}`);
    const response = await this.client.sendNode(stanza);

    return response;
  }

  public async baileysGetUSyncDevices(jids: string[], useCache: boolean, ignoreZeroDevices: boolean) {
    const response = await this.client.getUSyncDevices(jids, useCache, ignoreZeroDevices);

    return response;
  }

  public async baileysGenerateMessageTag() {
    const response = await this.client.generateMessageTag();

    return response;
  }

  public async baileysSignalRepositoryDecryptMessage(jid: string, type: 'pkmsg' | 'msg', ciphertext: string) {
    try {
      const ciphertextBuffer = Buffer.from(ciphertext, 'base64');

      const response = await this.client.signalRepository.decryptMessage({ jid, type, ciphertext: ciphertextBuffer });

      return response instanceof Uint8Array ? Buffer.from(response).toString('base64') : response;
    } catch (error) {
      this.logger.error('Error decrypting message:');
      this.logger.error(error);
      throw error;
    }
  }

  public async baileysGetAuthState() {
    const response = { me: this.client.authState.creds.me, account: this.client.authState.creds.account };

    return response;
  }

  //Business Controller
  public async fetchCatalog(instanceName: string, data: getCollectionsDto) {
    const jid = data.number ? createJid(data.number) : this.client?.user?.id;
    const limit = data.limit || 10;
    const cursor = null;

    const onWhatsapp = (await this.whatsappNumber({ numbers: [jid] }))?.shift();

    if (!onWhatsapp.exists) {
      throw new BadRequestException(onWhatsapp);
    }

    try {
      const info = (await this.whatsappNumber({ numbers: [jid] }))?.shift();
      const business = await this.fetchBusinessProfile(info?.jid);

      let catalog = await this.getCatalog({ jid: info?.jid, limit, cursor });
      let nextPageCursor = catalog.nextPageCursor;
      let nextPageCursorJson = nextPageCursor ? JSON.parse(atob(nextPageCursor)) : null;
      let pagination = nextPageCursorJson?.pagination_cursor
        ? JSON.parse(atob(nextPageCursorJson.pagination_cursor))
        : null;
      let fetcherHasMore = pagination?.fetcher_has_more === true ? true : false;

      let productsCatalog = catalog.products || [];
      let countLoops = 0;
      while (fetcherHasMore && countLoops < 4) {
        catalog = await this.getCatalog({ jid: info?.jid, limit, cursor: nextPageCursor });
        nextPageCursor = catalog.nextPageCursor;
        nextPageCursorJson = nextPageCursor ? JSON.parse(atob(nextPageCursor)) : null;
        pagination = nextPageCursorJson?.pagination_cursor
          ? JSON.parse(atob(nextPageCursorJson.pagination_cursor))
          : null;
        fetcherHasMore = pagination?.fetcher_has_more === true ? true : false;
        productsCatalog = [...productsCatalog, ...catalog.products];
        countLoops++;
      }

      return {
        wuid: info?.jid || jid,
        numberExists: info?.exists,
        isBusiness: business.isBusiness,
        catalogLength: productsCatalog.length,
        catalog: productsCatalog,
      };
    } catch (error) {
      this.logger.error(error);
      return { wuid: jid, name: null, isBusiness: false };
    }
  }

  public async getCatalog({
    jid,
    limit,
    cursor,
  }: GetCatalogOptions): Promise<{ products: Product[]; nextPageCursor: string | undefined }> {
    try {
      jid = jid ? createJid(jid) : this.instance.wuid;

      const catalog = await this.client.getCatalog({ jid, limit: limit, cursor: cursor });

      if (!catalog) {
        return { products: undefined, nextPageCursor: undefined };
      }

      return catalog;
    } catch (error) {
      throw new InternalServerErrorException('Error getCatalog', error.toString());
    }
  }

  public async fetchCollections(instanceName: string, data: getCollectionsDto) {
    const jid = data.number ? createJid(data.number) : this.client?.user?.id;
    const limit = data.limit <= 20 ? data.limit : 20; //(tem esse limite, não sei porque)

    const onWhatsapp = (await this.whatsappNumber({ numbers: [jid] }))?.shift();

    if (!onWhatsapp.exists) {
      throw new BadRequestException(onWhatsapp);
    }

    try {
      const info = (await this.whatsappNumber({ numbers: [jid] }))?.shift();
      const business = await this.fetchBusinessProfile(info?.jid);
      const collections = await this.getCollections(info?.jid, limit);

      return {
        wuid: info?.jid || jid,
        name: info?.name,
        numberExists: info?.exists,
        isBusiness: business.isBusiness,
        collectionsLength: collections?.length,
        collections: collections,
      };
    } catch {
      return { wuid: jid, name: null, isBusiness: false };
    }
  }

  public async getCollections(jid?: string | undefined, limit?: number): Promise<CatalogCollection[]> {
    try {
      jid = jid ? createJid(jid) : this.instance.wuid;

      const result = await this.client.getCollections(jid, limit);

      if (!result) {
        return [{ id: undefined, name: undefined, products: [], status: undefined }];
      }

      return result.collections;
    } catch (error) {
      throw new InternalServerErrorException('Error getCatalog', error.toString());
    }
  }

  public async fetchMessages(query: Query<Message>) {
    const keyFilters = query?.where?.key as ExtendedIMessageKey;

    const queryFilters = this.messageQueryFilters(query?.where);

    const where: Prisma.MessageWhereInput = {
      instanceId: this.instanceId,
      id: query?.where?.id,
      source: query?.where?.source,
      messageType: query?.where?.messageType,
      AND: [
        keyFilters?.id ? { key: { path: ['id'], equals: keyFilters?.id } } : {},
        typeof keyFilters?.fromMe === 'boolean' ? { key: { path: ['fromMe'], equals: keyFilters.fromMe } } : {},
        keyFilters?.participant ? { key: { path: ['participant'], equals: keyFilters?.participant } } : {},
        {
          OR: [
            keyFilters?.remoteJid ? { key: { path: ['remoteJid'], equals: keyFilters?.remoteJid } } : {},
            keyFilters?.remoteJidAlt ? { key: { path: ['remoteJidAlt'], equals: keyFilters?.remoteJidAlt } } : {},
          ],
        },
        ...queryFilters,
      ],
    };

    const count = await this.prismaRepository.message.count({ where });

    if (!query?.offset) {
      query.offset = 50;
    }

    if (!query?.page) {
      query.page = 1;
    }

    const messages = await this.prismaRepository.message.findMany({
      where,
      orderBy: { messageTimestamp: 'desc' },
      skip: query.offset * (query?.page === 1 ? 0 : (query?.page as number) - 1),
      take: query.offset,
      select: {
        id: true,
        key: true,
        pushName: true,
        messageType: true,
        message: true,
        messageTimestamp: true,
        instanceId: true,
        source: true,
        contextInfo: true,
        MessageUpdate: { select: { status: true } },
      },
    });

    const formattedMessages = messages.map((message) => {
      const messageKey = message.key as { fromMe: boolean; remoteJid: string; id: string; participant?: string };

      if (!message.pushName) {
        if (messageKey.fromMe) {
          message.pushName = 'Você';
        } else if (message.contextInfo) {
          const contextInfo = message.contextInfo as { participant?: string };
          if (contextInfo.participant) {
            message.pushName = contextInfo.participant.split('@')[0];
          } else if (messageKey.participant) {
            message.pushName = messageKey.participant.split('@')[0];
          }
        }
      }

      return message;
    });

    return {
      messages: {
        total: count,
        pages: Math.ceil(count / query.offset),
        currentPage: query.page,
        records: formattedMessages,
      },
    };
  }
}
