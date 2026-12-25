import {
  Controller,
  Post,
  Body,
  UnauthorizedException,
  Headers,
  Logger,
} from '@nestjs/common';
import { PlanSyncService } from '@gitroom/nestjs-libraries/services/plan-sync.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { IntegrationRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { createHash } from 'crypto';

/**
 * Publish idempotency window. A repeated /publish for the same channel +
 * media + caption inside this window returns the post that already exists
 * instead of publishing a second public copy (callers that time out and
 * retry used to create 2-4 copies). INTERNAL_PUBLISH_DEDUPE_SECONDS=0 turns
 * it off; a caller can bypass it per request with allowDuplicate:true.
 */
const PUBLISH_DEDUPE_SECONDS = Number(
  process.env.INTERNAL_PUBLISH_DEDUPE_SECONDS ?? 6 * 60 * 60
);
/** How long an in-flight claim blocks retries if the process dies mid-publish. */
const PUBLISH_PENDING_SECONDS = 15 * 60;

/** Networks whose API does not allow apps to delete a published post. */
const NETWORK_DELETE_HINT: Record<string, string> = {
  'instagram-standalone':
    'Instagram channels connected with Instagram Login cannot be deleted through the API (only Facebook-Login Instagram channels can). Delete it in the Instagram app.',
  tiktok:
    'TikTok does not let apps delete published videos. Delete it in the TikTok app.',
};

function publishDedupeKey(
  orgId: string,
  channel: InternalPublishChannel,
  body: InternalPublishBody
): string {
  const settings = (channel.settings || {}) as Record<string, unknown>;
  const raw = JSON.stringify([
    orgId,
    channel.integrationId,
    publishMediaItems(body)
      .map((m) => m.mediaId || m.mediaUrl || '')
      .join('|'),
    (body.contentHtml ?? body.caption ?? '').trim(),
    body.type ?? 'now',
    (body.type ?? 'now') === 'schedule' ? body.date ?? '' : '',
    settings.post_type ?? '',
  ]);
  return `internal-publish:dedupe:${createHash('sha256')
    .update(raw)
    .digest('hex')}`;
}

/** Random id for post/value/image blocks (mirrors the frontend publish client). */
function makeId(len: number): string {
  const chars =
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let i = 0; i < len; i++)
    out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

/**
 * Where a customer may be sent back after connecting a channel from a LetsTok
 * connect page. Default letstok.com; extra prefixes in
 * PUBLIC_RETURN_URL_PREFIXES (comma separated, full https prefixes).
 */
function isAllowedReturnUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const prefixes = [
    'https://letstok.com/',
    'https://www.letstok.com/',
    // LetsTok studio (Twins "Connect" page sends customers back here).
    'https://studio-tools.letstok.com/',
    'https://studio.letstok.com/',
    ...String(process.env.PUBLIC_RETURN_URL_PREFIXES || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
  ];
  return prefixes.some((p) => url.startsWith(p));
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Plain caption (lines) → Post-valid HTML (mirrors studio captionToPostHtml). */
function captionToPostHtml(text: string): string {
  const raw = (text || '').trim();
  if (!raw) return '<p>.</p>';
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return lines.map((l) => `<p>${escapeHtml(l.trim())}</p>`).join('');
}

interface InternalPublishChannel {
  integrationId: string;
  /** Provider-specific settings already built by the caller (LetsTok side). */
  settings?: Record<string, unknown>;
}

interface InternalPublishMediaItem {
  mediaUrl?: string;
  mediaId?: string;
}

/** Max items in one post (Instagram carousel limit). */
const MAX_PUBLISH_MEDIA = 10;

interface InternalPublishBody {
  firebaseUid: string;
  /** Public URL to import into the media library (mutually optional with mediaId). */
  mediaUrl?: string;
  /** Existing media id in the org's library (e.g. from /upload-from-url). */
  mediaId?: string;
  /**
   * Several media in one post (Instagram/Facebook carousel, multi-image X,
   * LinkedIn, Threads...). Takes precedence over mediaUrl/mediaId.
   */
  media?: InternalPublishMediaItem[];
  /**
   * Video cover image (public URL). Becomes the Reel cover on Instagram
   * (cover_url) and is kept on the post so previews can show it as a poster.
   */
  thumbnailUrl?: string;
  /** Cover frame offset in milliseconds (IG thumb_offset / TikTok video_cover_timestamp_ms). */
  thumbnailTimestamp?: number;
  caption?: string;
  contentHtml?: string;
  type?: 'now' | 'schedule' | 'draft';
  date?: string;
  shortLink?: boolean;
  channels: InternalPublishChannel[];
  /** Skip the idempotency check (the user really wants the same post twice). */
  allowDuplicate?: boolean;
}

function publishMediaItems(
  body: InternalPublishBody
): InternalPublishMediaItem[] {
  const list =
    Array.isArray(body.media) && body.media.length
      ? body.media
      : [{ mediaUrl: body.mediaUrl, mediaId: body.mediaId }];
  return list.filter((m) => !!(m?.mediaId || m?.mediaUrl));
}

@Controller('/api/internal')
export class InternalController {
  private readonly logger = new Logger(InternalController.name);

  constructor(
    private _planSyncService: PlanSyncService,
    private _integrationRepository: IntegrationRepository,
    private _integrationService: IntegrationService,
    private _notificationService: NotificationService,
    private _postsService: PostsService,
    private _mediaService: MediaService,
    private _integrationManager: IntegrationManager,
    private _refreshIntegrationService: RefreshIntegrationService,
  ) {}

  /**
   * Claim the idempotency key for one channel of a publish request.
   * Returns null when this request may publish, or the post that already
   * exists / is still being created for the same content.
   */
  private async claimPublishKey(
    key: string,
    orgId: string
  ): Promise<
    | null
    | { postId: string | null; inProgress?: boolean; state?: string; releaseURL?: string | null }
  > {
    try {
      const existing = await ioRedis.get(key);
      if (existing) {
        const rec = JSON.parse(existing) as { postId?: string };
        if (!rec?.postId) return { postId: null, inProgress: true };
        const chain = await this._postsService
          .getPostsRecursively(rec.postId, false, orgId, true)
          .catch(() => [] as any[]);
        const root: any = chain?.[0];
        // The earlier copy was deleted or failed: allow a fresh publish.
        if (!root || root.state === 'ERROR') {
          await ioRedis.set(
            key,
            JSON.stringify({ state: 'pending', at: Date.now() }),
            'EX',
            PUBLISH_PENDING_SECONDS
          );
          return null;
        }
        return {
          postId: rec.postId,
          state: root.state,
          releaseURL: root.releaseURL ?? null,
        };
      }
      const ok = await ioRedis.set(
        key,
        JSON.stringify({ state: 'pending', at: Date.now() }),
        'EX',
        PUBLISH_PENDING_SECONDS,
        'NX'
      );
      // Another request for the same content claimed it a moment ago.
      if (ok !== 'OK') return { postId: null, inProgress: true };
      return null;
    } catch (err: any) {
      // Redis trouble must never block posting.
      this.logger.warn(`Publish dedupe check skipped: ${err?.message}`);
      return null;
    }
  }

  private async releasePublishKeys(keys: string[]): Promise<void> {
    await Promise.all(keys.map((k) => ioRedis.del(k).catch(() => 0)));
  }

  private assertInternalKey(apiKey: string): void {
    const expectedKey = process.env.INTERNAL_API_KEY;
    if (!expectedKey || !apiKey || apiKey !== expectedKey) {
      throw new UnauthorizedException('Invalid or missing internal API key');
    }
  }

  /**
   * LetsTok managed-service onboarding (A.1): create the customer's LetsTok
   * Social user + org server-side, so connect links, publishing and the
   * Clients Desk work before (or without) the customer ever opening Social.
   * Idempotent; a later Firebase SSO by the same person lands in this org.
   */
  @Post('/provision')
  async provision(
    @Headers('x-internal-api-key') apiKey: string,
    @Body()
    body: { firebaseUid: string; email: string; name?: string; company?: string }
  ) {
    this.assertInternalKey(apiKey);
    if (!body?.firebaseUid?.trim() || !body?.email?.trim()) {
      return { success: false, message: 'firebaseUid and email are required' };
    }
    try {
      const result = await this._planSyncService.provisionFirebaseOrg(body);
      this.logger.log(
        `Provision firebaseUid=${body.firebaseUid} → org ${result.orgId} (created=${result.created}, userCreated=${result.userCreated})`
      );
      return { success: true, ...result };
    } catch (err: any) {
      this.logger.error(`provision failed for ${body.firebaseUid}: ${err?.message}`);
      return { success: false, message: err?.message ?? 'Provision failed' };
    }
  }

  /**
   * The LetsTok account was deleted for good. Removes its channels (with their
   * scheduled posts and tokens), its library, and frees its e-mail. Posts that
   * are already public stay on the networks. Succeeds when there is no account.
   */
  @Post('/account/delete')
  async deleteAccount(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string }
  ) {
    this.assertInternalKey(apiKey);
    const uid = body?.firebaseUid?.trim();
    if (!uid) {
      return { success: false, message: 'firebaseUid is required' };
    }
    try {
      let channels = 0;
      for (const orgId of await this._planSyncService.getOwnOrgIds(uid)) {
        const list = await this._integrationRepository.getIntegrationsList(orgId);
        for (const channel of list) {
          const groups = await this._integrationService.getPostsForChannel(
            orgId,
            channel.id
          );
          for (const g of groups) {
            await this._postsService.deletePost(orgId, g.group);
          }
          await this._integrationService.deleteChannel(orgId, channel.id);
          channels++;
        }
      }
      await this._planSyncService.eraseFirebaseUser(uid);
      this.logger.log(`Erased account of firebaseUid=${uid} (${channels} channels)`);
      return { success: true, channels };
    } catch (err: any) {
      this.logger.error(`account delete failed for ${uid}: ${err?.message}`);
      return { success: false, message: err?.message ?? 'Account delete failed' };
    }
  }

  /**
   * Delegated access ("Marketing Manager", LetsTok Studio feature): add the
   * manager's Postiz user to the client's org as ADMIN so they can manage
   * channels and post from the Postiz UI. Idempotent.
   */
  @Post('/delegations/upsert')
  async delegationUpsert(
    @Headers('x-internal-api-key') apiKey: string,
    @Body()
    body: { managerFirebaseUid: string; clientFirebaseUid: string }
  ) {
    this.assertInternalKey(apiKey);
    if (!body?.managerFirebaseUid || !body?.clientFirebaseUid) {
      return {
        success: false,
        message: 'managerFirebaseUid and clientFirebaseUid are required',
      };
    }
    const result = await this._planSyncService.upsertDelegationMembership(
      body.managerFirebaseUid,
      body.clientFirebaseUid
    );
    this.logger.log(
      `Delegation upsert manager=${body.managerFirebaseUid} client=${body.clientFirebaseUid} → ${JSON.stringify(
        result
      )}`
    );
    return result;
  }

  /** Delegated access: remove the manager from the client's org (revoked). */
  @Post('/delegations/remove')
  async delegationRemove(
    @Headers('x-internal-api-key') apiKey: string,
    @Body()
    body: { managerFirebaseUid: string; clientFirebaseUid: string }
  ) {
    this.assertInternalKey(apiKey);
    if (!body?.managerFirebaseUid || !body?.clientFirebaseUid) {
      return {
        success: false,
        message: 'managerFirebaseUid and clientFirebaseUid are required',
      };
    }
    const result = await this._planSyncService.removeDelegationMembership(
      body.managerFirebaseUid,
      body.clientFirebaseUid
    );
    this.logger.log(
      `Delegation remove manager=${body.managerFirebaseUid} client=${body.clientFirebaseUid} → ${JSON.stringify(
        result
      )}`
    );
    return result;
  }

  @Post('/invalidate-plan-cache')
  async invalidatePlanCache(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string }
  ) {
    const expectedKey = process.env.INTERNAL_API_KEY;
    if (!expectedKey || !apiKey || apiKey !== expectedKey) {
      throw new UnauthorizedException('Invalid or missing internal API key');
    }

    if (!body.firebaseUid) {
      return { success: false, message: 'firebaseUid is required' };
    }

    await this._planSyncService.invalidateCache(body.firebaseUid);
    this.logger.log(
      `Plan cache invalidated for firebaseUid: ${body.firebaseUid}`
    );
    return { success: true };
  }

  @Post('/enforce-channel-limit')
  async enforceChannelLimit(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string; maxChannels: number }
  ) {
    const expectedKey = process.env.INTERNAL_API_KEY;
    if (!expectedKey || !apiKey || apiKey !== expectedKey) {
      throw new UnauthorizedException('Invalid or missing internal API key');
    }

    if (!body.firebaseUid || body.maxChannels === undefined) {
      return {
        success: false,
        message: 'firebaseUid and maxChannels are required',
      };
    }

    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(
      body.firebaseUid
    );
    if (!orgId) {
      this.logger.warn(
        `No org found for firebaseUid: ${body.firebaseUid}`
      );
      return { success: true, disabled: 0, message: 'No org found' };
    }

    const activeChannels =
      await this._integrationRepository.getIntegrationsList(orgId);
    const activeCount = activeChannels.filter((c) => !c.disabled).length;
    const excess = activeCount - body.maxChannels;

    if (excess <= 0) {
      return { success: true, disabled: 0 };
    }

    const disabledCount = await this._integrationRepository.disableIntegrations(
      orgId,
      excess
    );

    if (body.maxChannels <= 2) {
      try {
        await this._integrationService.changeActiveCron(orgId);
      } catch (err: any) {
        this.logger.warn(`Failed to terminate autopost workflows: ${err?.message}`);
      }
    }

    await this._notificationService.inAppNotification(
      orgId,
      'Channels disabled',
      `Your plan was downgraded. ${disabledCount} channel(s) were disabled due to your plan limit of ${body.maxChannels} channels. You can choose which channels to keep active in your settings.`
    );

    this.logger.log(
      `Disabled ${disabledCount} channels for org ${orgId} (firebaseUid: ${body.firebaseUid}, max: ${body.maxChannels})`
    );

    return { success: true, disabled: disabledCount };
  }

  /**
   * List a user's connected (non-disabled) channels, for the WhatsApp publish
   * picker. Resolves the org from the Firebase UID.
   */
  @Post('/integrations')
  async listIntegrations(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string }
  ) {
    this.assertInternalKey(apiKey);

    if (!body.firebaseUid) {
      return { success: false, message: 'firebaseUid is required' };
    }

    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(
      body.firebaseUid
    );
    if (!orgId) {
      return { success: false, message: 'No organization found' };
    }

    const list = await this._integrationRepository.getIntegrationsList(orgId);
    const integrations = list
      .filter((i) => !i.disabled && !i.deletedAt)
      .map((i) => ({
        id: i.id,
        name: i.name,
        identifier: i.providerIdentifier,
        picture: i.picture,
        // Provider account id (Facebook Page id / Instagram user id). Needed by
        // callers to compose a Meta Ads `object_story_id` (<pageId>_<postId>)
        // so an organic post can be boosted into an ad with no manual step.
        internalId: i.internalId,
        // Per-network caption character limit, so callers can keep posts compliant.
        maxLength: this.safeMaxLength(i.providerIdentifier),
        // The channel's token expired and the owner must reconnect it before
        // posts go out (Clients Desk channel health).
        refreshNeeded: !!(i as { refreshNeeded?: boolean }).refreshNeeded,
      }));

    return { success: true, integrations };
  }

  /**
   * Remove one connected channel from the user's org (Clients Desk "Remove
   * channel"). Same as deleting it in the Social UI: its posts are removed from
   * LetsTok Social and the channel is soft-deleted with its tokens cleared.
   * Posts already live on the network stay there.
   */
  @Post('/integrations/delete')
  async deleteIntegration(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string; id: string }
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid || !body.id) {
      return { success: false, message: 'firebaseUid and id are required' };
    }
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(
      body.firebaseUid
    );
    if (!orgId) {
      return { success: false, message: 'No organization found' };
    }
    const list = await this._integrationRepository.getIntegrationsList(orgId);
    const channel = list.find((i) => i.id === body.id && !i.deletedAt);
    if (!channel) {
      return { success: false, message: 'Channel not found on this account' };
    }
    const groups = await this._integrationService.getPostsForChannel(
      orgId,
      body.id
    );
    for (const g of groups) {
      await this._postsService.deletePost(orgId, g.group).catch((err: any) => {
        this.logger.warn(
          `Removing post group ${g.group} of channel ${body.id} failed: ${err?.message}`
        );
      });
    }
    await this._integrationService.deleteChannel(orgId, body.id);
    this.logger.log(
      `Deleted channel ${body.id} (${channel.providerIdentifier}) for org ${orgId}`
    );
    return {
      success: true,
      id: body.id,
      name: channel.name,
      identifier: channel.providerIdentifier,
      postsRemoved: groups.length,
    };
  }

  /** Best-effort per-provider caption char limit (null if unknown). */
  private safeMaxLength(identifier: string): number | null {
    try {
      const provider = this._integrationManager.getSocialIntegration(identifier);
      const len = (provider as any)?.maxLength?.();
      return typeof len === 'number' ? len : null;
    } catch {
      return null;
    }
  }

  /** Caption character limits for all supported networks (for pre-connect guidance). */
  @Post('/network-limits')
  async networkLimits(@Headers('x-internal-api-key') apiKey: string) {
    this.assertInternalKey(apiKey);
    const limits: Record<string, number | null> = {};
    for (const network of this._integrationManager.getAllowedSocialsIntegrations()) {
      limits[network] = this.safeMaxLength(network);
    }
    return { success: true, limits };
  }

  /**
   * Publish a single media post to one or more of the user's channels on their
   * behalf. `settings` per channel are built by the caller (LetsTok side);
   * `mapTypeToPost` injects `__type` and validates against the provider DTOs.
   *
   * NOTE: bypasses the @CheckPolicies([Create, POSTS_PER_MONTH]) guard that the
   * normal POST /posts route applies (accepted, see plan decision #1).
   */
  @Post('/publish')
  async publish(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: InternalPublishBody
  ) {
    this.assertInternalKey(apiKey);

    if (!body.firebaseUid) {
      return { success: false, message: 'firebaseUid is required' };
    }
    const mediaItems = publishMediaItems(body);
    if (!mediaItems.length) {
      return { success: false, message: 'mediaUrl or mediaId is required' };
    }
    if (mediaItems.length > MAX_PUBLISH_MEDIA) {
      return {
        success: false,
        message: `A post can have at most ${MAX_PUBLISH_MEDIA} media items`,
      };
    }
    if (!body.channels?.length) {
      return { success: false, message: 'At least one channel is required' };
    }

    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(
      body.firebaseUid
    );
    if (!orgId) {
      return { success: false, message: 'No organization found' };
    }

    // LetsTok "Start free": new Free accounts can connect channels but not
    // post. This route bypasses @CheckPolicies, so enforce the override here.
    const planDetails = await this._planSyncService.getPlanDetails(
      body.firebaseUid
    );
    if (planDetails?.postsPerMonth === 0) {
      return {
        success: false,
        errorCode: 'POSTING_REQUIRES_PLAN',
        message:
          'Posting starts with a paid LetsTok plan. The Free plan can connect channels but not publish or schedule posts. Try Starter for 3 days for $1.',
      };
    }

    // Validate that every requested channel belongs to this org and is active.
    const orgIntegrations =
      await this._integrationRepository.getIntegrationsList(orgId);
    const allowedIds = new Set(
      orgIntegrations.filter((i) => !i.disabled && !i.deletedAt).map((i) => i.id)
    );
    const invalid = body.channels.filter(
      (c) => !c.integrationId || !allowedIds.has(c.integrationId)
    );
    if (invalid.length) {
      return {
        success: false,
        message: `Unknown or inactive channel(s): ${invalid
          .map((c) => c.integrationId)
          .join(', ')}`,
      };
    }

    // Idempotency: one public copy per channel + media + caption, however
    // many times a caller retries (e.g. after its own HTTP timeout).
    const reused: Record<string, unknown>[] = [];
    const keyByIntegration = new Map<string, string>();
    let channelsToCreate = body.channels;
    if (!body.allowDuplicate && PUBLISH_DEDUPE_SECONDS > 0) {
      channelsToCreate = [];
      for (const c of body.channels) {
        const key = publishDedupeKey(orgId, c, body);
        const hit = await this.claimPublishKey(key, orgId);
        if (hit) {
          reused.push({
            postId: hit.postId,
            integration: c.integrationId,
            duplicate: true,
            ...(hit.inProgress ? { inProgress: true } : {}),
            ...(hit.state ? { state: hit.state } : {}),
            ...(hit.releaseURL ? { releaseURL: hit.releaseURL } : {}),
          });
        } else {
          keyByIntegration.set(c.integrationId, key);
          channelsToCreate.push(c);
        }
      }
      if (reused.length) {
        this.logger.warn(
          `Internal publish: ${reused.length} duplicate channel request(s) skipped for org ${orgId}`
        );
      }
      if (!channelsToCreate.length) {
        return {
          success: true,
          duplicate: true,
          posts: reused,
          message:
            'This exact post was already sent to these channels, so nothing new was published. Use the existing post ids (check get_post_publish_status). Pass allowDuplicate:true only if the user really wants a second copy.',
        };
      }
    }
    const claimedKeys = [...keyByIntegration.values()];

    // Resolve each media item: an existing library id, or import from URL.
    type ResolvedMedia = {
      id: string;
      path: string;
      thumbnail?: string | null;
      thumbnailTimestamp?: number | null;
    };
    const medias: ResolvedMedia[] = [];
    for (const item of mediaItems) {
      if (item.mediaId) {
        const existing = await this._mediaService.getMediaById(item.mediaId);
        if (
          !existing ||
          existing.organizationId !== orgId ||
          existing.deletedAt
        ) {
          await this.releasePublishKeys(claimedKeys);
          return {
            success: false,
            message: `Media ${item.mediaId} not found in this account's library`,
          };
        }
        medias.push({
          id: existing.id,
          path: existing.path,
          thumbnail: (existing as any).thumbnail ?? null,
          thumbnailTimestamp: (existing as any).thumbnailTimestamp ?? null,
        });
      } else {
        try {
          medias.push(
            (await this._mediaService.importFromUrl(
              orgId,
              item.mediaUrl
            )) as ResolvedMedia
          );
        } catch (err: any) {
          this.logger.error(
            `Internal publish media import failed for ${body.firebaseUid}: ${err?.message}`
          );
          await this.releasePublishKeys(claimedKeys);
          return {
            success: false,
            message: `Media import failed (${item.mediaUrl}): ${
              err?.message ?? 'unknown error'
            }`,
          };
        }
      }
    }

    // Cover for video posts: caller-supplied wins (single-media posts only),
    // else what the library has for each item.
    const singleMedia = medias.length === 1;
    const callerThumbnail =
      singleMedia &&
      typeof body.thumbnailUrl === 'string' &&
      /^https?:\/\//i.test(body.thumbnailUrl)
        ? body.thumbnailUrl
        : undefined;
    const callerThumbnailTimestamp =
      singleMedia &&
      typeof body.thumbnailTimestamp === 'number' &&
      Number.isFinite(body.thumbnailTimestamp) &&
      body.thumbnailTimestamp >= 0
        ? Math.round(body.thumbnailTimestamp)
        : undefined;
    const images = medias.map((m) => {
      const thumbnail = callerThumbnail || m.thumbnail || undefined;
      const thumbnailTimestamp =
        callerThumbnailTimestamp ?? m.thumbnailTimestamp ?? undefined;
      return {
        id: makeId(10),
        path: m.path,
        ...(thumbnail ? { thumbnail } : {}),
        ...(thumbnailTimestamp != null ? { thumbnailTimestamp } : {}),
      };
    });

    const type = body.type ?? 'now';
    const date = body.date ?? new Date().toISOString();
    const contentHtml =
      body.contentHtml ?? captionToPostHtml(body.caption ?? '');

    const postBody = {
      type,
      date,
      shortLink: body.shortLink ?? false,
      tags: [] as { value: string; label: string }[],
      posts: channelsToCreate.map((c) => ({
        integration: { id: c.integrationId },
        settings: c.settings ?? {},
        value: [
          {
            content: contentHtml,
            id: makeId(10),
            delay: 0,
            image: images,
          },
        ],
      })),
    };

    try {
      const mapped = await this._postsService.mapTypeToPost(
        postBody as any,
        orgId
      );
      const result = await this._postsService.createPost(orgId, mapped);
      this.logger.log(
        `Internal publish created ${result.length} post(s) for org ${orgId} (firebaseUid: ${body.firebaseUid})`
      );
      await Promise.all(
        (result as { postId?: string; integration?: string }[]).map((p) => {
          const key = p.integration && keyByIntegration.get(p.integration);
          if (!key || !p.postId) return Promise.resolve();
          return ioRedis
            .set(key, JSON.stringify({ postId: p.postId }), 'EX', PUBLISH_DEDUPE_SECONDS)
            .catch(() => undefined);
        })
      );
      return {
        success: true,
        posts: [...result, ...reused],
        ...(reused.length
          ? {
              message:
                'Some channels already had this exact post, so they were not published again (marked duplicate:true).',
            }
          : {}),
      };
    } catch (err: any) {
      this.logger.error(
        `Internal publish failed for ${body.firebaseUid}: ${err?.message}`
      );
      await this.releasePublishKeys(claimedKeys);
      return {
        success: false,
        message: err?.response?.message ?? err?.message ?? 'Publish failed',
      };
    }
  }

  /** Return the OAuth URL the user clicks to connect a social channel. */
  @Post('/connect-url')
  async connectUrl(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string; integration: string; returnUrl?: string },
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid || !body.integration) {
      return { success: false, message: 'firebaseUid and integration are required' };
    }
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(body.firebaseUid);
    if (!orgId) return { success: false, message: 'No organization found' };
    if (!this._integrationManager.getAllowedSocialsIntegrations().includes(body.integration)) {
      return { success: false, message: `Integration "${body.integration}" is not allowed` };
    }
    let returnUrl: string | undefined;
    if (body.returnUrl) {
      if (!isAllowedReturnUrl(body.returnUrl)) {
        return { success: false, message: 'returnUrl is not on an allowed domain' };
      }
      returnUrl = body.returnUrl;
    }
    try {
      const provider = this._integrationManager.getSocialIntegration(body.integration);
      const { codeVerifier, state, url } = await (provider as any).generateAuthUrl();
      await ioRedis.set(`organization:${state}`, orgId, 'EX', 3600);
      await ioRedis.set(`login:${state}`, codeVerifier, 'EX', 3600);
      if (returnUrl) {
        // `redirect:` is the existing public-flow key: the no-auth callback
        // returns it as returnURL and the callback page redirects there.
        // `connect-return:` survives a failed connection so the callback
        // page can still send the customer back with ?error=<network>.
        await ioRedis.set(`redirect:${state}`, returnUrl, 'EX', 3600);
        await ioRedis.set(`connect-return:${state}`, returnUrl, 'EX', 3600);
      }
      return { success: true, url, state };
    } catch (err: any) {
      this.logger.error(`connect-url failed for ${body.firebaseUid}: ${err?.message}`);
      return { success: false, message: err?.message ?? 'Failed to generate auth url' };
    }
  }

  /** Import a media URL into the user's Letstok Social media library. */
  @Post('/upload-from-url')
  async uploadFromUrl(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string; url: string; filename?: string },
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid || !body.url) {
      return { success: false, message: 'firebaseUid and url are required' };
    }
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(body.firebaseUid);
    if (!orgId) return { success: false, message: 'No organization found' };
    try {
      const media = await this._mediaService.importFromUrl(orgId, body.url, body.filename);
      return { success: true, media };
    } catch (err: any) {
      return { success: false, message: err?.message ?? 'Upload failed' };
    }
  }

  /** List the user's posts in a date range (also used for a calendar snapshot). */
  @Post('/posts/list')
  async postsList(
    @Headers('x-internal-api-key') apiKey: string,
    @Body()
    body: {
      firebaseUid: string;
      startDate: string;
      endDate: string;
      customer?: string;
      /** Attach each post's media (image: [{id, path}]) — for the LetsTok Clients Desk review queue. */
      includeMedia?: boolean;
    },
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid) return { success: false, message: 'firebaseUid is required' };
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(body.firebaseUid);
    if (!orgId) return { success: false, message: 'No organization found' };
    try {
      const posts: any[] = await this._postsService.getPosts(orgId, {
        startDate: body.startDate,
        endDate: body.endDate,
        customer: body.customer,
      } as any);
      if (body.includeMedia) {
        // getPosts selects no media; fetch it per post (bounded, newest first).
        const ids = posts.map((p) => p.id).slice(0, 60);
        const media = new Map<string, any[]>();
        await Promise.all(
          ids.map(async (id) => {
            try {
              const full = await this._postsService.getPost(orgId, id);
              const first = full?.posts?.find((x: any) => x.id === id) || full?.posts?.[0];
              if (first) media.set(id, Array.isArray(first.image) ? first.image : []);
            } catch {
              /* leave media empty for this post */
            }
          }),
        );
        for (const p of posts) if (media.has(p.id)) p.image = media.get(p.id);
      }
      return { success: true, posts };
    } catch (err: any) {
      return { success: false, message: err?.message ?? 'Failed to list posts' };
    }
  }

  /**
   * Edit a post and/or change its state (LetsTok Clients Desk: approve a parked
   * draft). Uses the same upsert-by-id path as the editor, so the post keeps
   * its id, media, channel, settings and tags.
   *   type 'update'   — change caption/date only, keep the current state
   *   type 'draft'    — keep (or put back) as a draft
   *   type 'schedule' — publish at `date` (required)
   *   type 'now'      — publish now
   * A post that is already published can only be updated with type 'update'.
   */
  @Post('/posts/update')
  async postsUpdate(
    @Headers('x-internal-api-key') apiKey: string,
    @Body()
    body: {
      firebaseUid: string;
      id: string;
      caption?: string;
      contentHtml?: string;
      date?: string;
      type?: 'update' | 'draft' | 'schedule' | 'now';
    },
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid || !body.id) {
      return { success: false, message: 'firebaseUid and id are required' };
    }
    const type = body.type ?? 'update';
    if (!['update', 'draft', 'schedule', 'now'].includes(type)) {
      return { success: false, message: 'type must be update, draft, schedule or now' };
    }
    if (type === 'schedule' && !body.date) {
      return { success: false, message: 'date is required to schedule' };
    }
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(body.firebaseUid);
    if (!orgId) return { success: false, message: 'No organization found' };

    let existing: any;
    try {
      existing = await this._postsService.getPost(orgId, body.id);
    } catch {
      existing = null;
    }
    const first = existing?.posts?.[0];
    if (!first) return { success: false, message: 'Post not found' };
    if (first.state === 'PUBLISHED' && type !== 'update') {
      return { success: false, message: 'This post is already published' };
    }

    const newContent =
      body.contentHtml ??
      (typeof body.caption === 'string' ? captionToPostHtml(body.caption) : null);
    const date =
      type === 'now'
        ? new Date().toISOString()
        : body.date ?? new Date(first.publishDate).toISOString();
    const { __type, ...settings } = (existing.settings || {}) as Record<string, unknown>;
    const tags = ((first.tags as { tag?: { name?: string } }[] | undefined) || [])
      .map((t) => t?.tag?.name)
      .filter((n): n is string => !!n)
      .map((n) => ({ value: n, label: n }));

    const postBody = {
      type,
      date,
      shortLink: false,
      tags,
      posts: [
        {
          integration: { id: existing.integration },
          settings,
          value: existing.posts.map((p: any, i: number) => ({
            id: p.id,
            content: i === 0 && newContent !== null ? newContent : p.content,
            delay: p.delay ?? 0,
            image: p.image ?? [],
          })),
        },
      ],
    };

    try {
      const mapped = await this._postsService.mapTypeToPost(postBody as any, orgId);
      const result = await this._postsService.createPost(orgId, mapped);
      this.logger.log(`Internal post update ${body.id} (${type}) for org ${orgId}`);
      return { success: true, type, posts: result };
    } catch (err: any) {
      this.logger.error(`Internal post update failed for ${body.id}: ${err?.message}`);
      return {
        success: false,
        message: err?.response?.message ?? err?.message ?? 'Update failed',
      };
    }
  }

  /**
   * Delete a post by id. scope 'everywhere' (default) removes a published
   * post from the network itself first, and only then from LetsTok. When the
   * network does not allow it (or refuses), the LetsTok record is KEPT so the
   * live link stays findable, and the reply says to delete it by hand.
   * scope 'letstok_only' removes just the LetsTok record (old behaviour).
   * Unpublished posts (draft / queued / error) are simply cancelled.
   */
  @Post('/posts/delete')
  async postsDelete(
    @Headers('x-internal-api-key') apiKey: string,
    @Body()
    body: {
      firebaseUid: string;
      id: string;
      scope?: 'everywhere' | 'letstok_only';
    },
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid || !body.id) {
      return { success: false, message: 'firebaseUid and id are required' };
    }
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(body.firebaseUid);
    if (!orgId) return { success: false, message: 'No organization found' };
    const scope = body.scope === 'letstok_only' ? 'letstok_only' : 'everywhere';
    try {
      const chain = (await this._postsService.getPostsRecursively(
        body.id,
        true,
        orgId,
        true
      )) as any[];
      const root = chain?.[0];
      if (!root) return { success: false, message: 'Post not found' };

      const integration = root.integration;
      const provider: string = integration?.providerIdentifier ?? '';
      const releaseURL: string | null = root.releaseURL ?? null;
      const live = chain.filter((p) => p?.releaseId);

      let removedFromNetwork: boolean | 'not_published' = 'not_published';
      if (scope === 'everywhere' && live.length) {
        const social = this._integrationManager.getSocialIntegration(provider);
        if (!social?.deletePublished) {
          return {
            success: false,
            errorCode: 'NETWORK_DELETE_UNSUPPORTED',
            provider,
            releaseURL,
            removedFromNetwork: false,
            removedFromLetsTok: false,
            message:
              `${
                NETWORK_DELETE_HINT[provider] ??
                `${provider || 'This network'} does not let LetsTok delete published posts. Delete it by hand in the app.`
              } The post is still live${releaseURL ? ` at ${releaseURL}` : ''}. ` +
              "The LetsTok record was kept so you can find it. After deleting it by hand, call delete_post again with scope 'letstok_only' to remove the record.",
          };
        }
        let accessToken: string = integration.token;
        if (
          integration.tokenExpiration &&
          new Date(integration.tokenExpiration).getTime() < Date.now() + 60_000
        ) {
          const refreshed = await this._refreshIntegrationService
            .refresh(integration)
            .catch(() => false as const);
          if (refreshed && refreshed.accessToken) accessToken = refreshed.accessToken;
        }
        try {
          // Thread replies first, then the main post.
          for (const p of [...live].reverse()) {
            await social.deletePublished(accessToken, p.releaseId, integration);
          }
          removedFromNetwork = true;
        } catch (err: any) {
          this.logger.warn(
            `Network delete failed for post ${body.id} (${provider}): ${err?.message}`
          );
          return {
            success: false,
            errorCode: 'NETWORK_DELETE_FAILED',
            provider,
            releaseURL,
            removedFromNetwork: false,
            removedFromLetsTok: false,
            message:
              `${err?.message ?? 'The network refused the delete.'} The post is still live${
                releaseURL ? ` at ${releaseURL}` : ''
              }. The LetsTok record was kept. Delete it by hand, then call delete_post again with scope 'letstok_only'.`,
          };
        }
      }

      await this._postsService.deletePost(orgId, root.group);
      return {
        success: true,
        provider,
        releaseURL,
        removedFromNetwork: scope === 'letstok_only' ? false : removedFromNetwork,
        removedFromLetsTok: true,
        message:
          scope === 'letstok_only'
            ? `Removed from LetsTok only.${releaseURL ? ` The post itself is still live at ${releaseURL} unless it was deleted by hand.` : ''}`
            : removedFromNetwork === true
            ? `Deleted from ${provider} and from LetsTok.`
            : 'The post was not published yet; it was cancelled and removed from LetsTok.',
      };
    } catch (err: any) {
      return { success: false, message: err?.message ?? 'Failed to delete post' };
    }
  }

  /** Analytics (click tracking) for a single post. */
  @Post('/posts/analytics')
  async postsAnalytics(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string; id: string },
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid || !body.id) {
      return { success: false, message: 'firebaseUid and id are required' };
    }
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(body.firebaseUid);
    if (!orgId) return { success: false, message: 'No organization found' };
    try {
      const statistics = await this._postsService.getStatistics(orgId, body.id);
      return { success: true, statistics };
    } catch (err: any) {
      return { success: false, message: err?.message ?? 'Failed to get analytics' };
    }
  }

  /**
   * Per-post platform insights — labeled metric series (views/impressions/
   * engagement) for a single published post, pulled from the network's analytics.
   * Same data the dashboard's /analytics/post/:id endpoint returns.
   */
  @Post('/posts/insights')
  async postsInsights(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string; id: string; date?: string | number },
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid || !body.id) {
      return { success: false, message: 'firebaseUid and id are required' };
    }
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(body.firebaseUid);
    if (!orgId) return { success: false, message: 'No organization found' };
    try {
      const insights = await this._postsService.checkPostAnalytics(
        orgId,
        body.id,
        Number(body.date ?? 30),
      );
      return { success: true, insights };
    } catch (err: any) {
      return { success: false, message: err?.message ?? 'Failed to get post insights' };
    }
  }

  /**
   * Platform analytics for ONE connected channel (followers, impressions,
   * engagement, etc.) over the last `date` days. checkAnalytics only uses
   * org.id, so the resolved orgId is enough.
   */
  @Post('/channel-analytics')
  async channelAnalytics(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string; integrationId: string; date?: string },
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid || !body.integrationId) {
      return { success: false, message: 'firebaseUid and integrationId are required' };
    }
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(body.firebaseUid);
    if (!orgId) return { success: false, message: 'No organization found' };
    try {
      const analytics = await this._integrationService.checkAnalytics(
        { id: orgId } as any,
        body.integrationId,
        body.date ?? '30',
      );
      return { success: true, analytics };
    } catch (err: any) {
      return { success: false, message: err?.message ?? 'Failed to get channel analytics' };
    }
  }

  /**
   * Unified analytics overview — per-channel platform analytics for ALL the
   * user's connected social channels in one call. Each channel is returned
   * separately (metrics differ per network); the caller composes the summary.
   */
  @Post('/analytics-overview')
  async analyticsOverview(
    @Headers('x-internal-api-key') apiKey: string,
    @Body() body: { firebaseUid: string; date?: string },
  ) {
    this.assertInternalKey(apiKey);
    if (!body.firebaseUid) return { success: false, message: 'firebaseUid is required' };
    const orgId = await this._planSyncService.getOrgIdByFirebaseUid(body.firebaseUid);
    if (!orgId) return { success: false, message: 'No organization found' };
    const date = body.date ?? '30';
    const list = await this._integrationRepository.getIntegrationsList(orgId);
    const social = list.filter(
      (i) => !i.disabled && !i.deletedAt && i.type === 'social',
    );
    const channels = await Promise.all(
      social.map(async (i) => {
        try {
          const analytics = await this._integrationService.checkAnalytics(
            { id: orgId } as any,
            i.id,
            date,
          );
          return {
            id: i.id,
            name: i.name,
            identifier: i.providerIdentifier,
            picture: i.picture,
            analytics,
          };
        } catch (err: any) {
          return {
            id: i.id,
            name: i.name,
            identifier: i.providerIdentifier,
            error: err?.message ?? 'analytics unavailable',
          };
        }
      }),
    );
    return { success: true, days: Number(date), channels };
  }
}
