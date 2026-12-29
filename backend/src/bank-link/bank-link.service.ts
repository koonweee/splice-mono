import {
  resolveReconnectAccountReplacement,
  type ReconnectAccountTarget,
} from './reconnect-account-identity';
import { BankLinkHealthService } from './bank-link-health.service';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import dayjs from 'dayjs';
import timezone from 'dayjs/plugin/timezone';
import utc from 'dayjs/plugin/utc';
import { In, IsNull, Not, Repository } from 'typeorm';
import { AccountEntity } from '../account/account.entity';
import { BalanceColumns } from '../common/balance.columns';
import { OwnedCrudService } from '../common/owned-crud.service';
import {
  LinkedAccountCreatedEvent,
  LinkedAccountEvents,
  LinkedAccountUpdatedEvent,
} from '../events/account.events';
import {
  BankLinkEvents,
  BankLinkNeedsAttentionEvent,
} from '../events/bank-link.events';
import { InvestmentService } from '../investment/investment.service';
import { TransactionService } from '../transaction/transaction.service';
import type { Account, CreateAccountDto } from '../types/Account';
import type {
  APIAccount,
  CreateBankLinkDto,
  InitiateLinkResponse,
  LinkCompletionResponse,
  SanitizedBankLink,
  TransactionSyncResponse,
  UpdateBankLinkDto,
} from '../types/BankLink';
import type {
  InvestmentHoldingsSyncResult,
  InvestmentTransactionsSyncResult,
} from '../types/Investment';
import { UserService } from '../user/user.service';
import { WebhookEventService } from '../webhook-event/webhook-event.service';
import { BankLinkEntity } from './bank-link.entity';
import {
  BANK_LINK_LIFECYCLE_LOCK_SQL,
  BANK_LINK_LIFECYCLE_TRANSACTION_LOCK_SQL,
  BANK_LINK_LIFECYCLE_UNLOCK_SQL,
} from './bank-link-lifecycle-lock';
import type { IBankLinkProvider } from './providers/bank-link-provider.interface';
import { ProviderRegistry } from './providers/provider.registry';

type LinkConversionContext = {
  mode: 'convert-manual-account';
  convertAccountId: string;
};

type LinkUpdateContext = {
  mode: 'update-bank-link';
  bankLinkId: string;
  target?: ReconnectAccountTarget;
};

type LinkFlowContext = LinkConversionContext | LinkUpdateContext;

const INVESTMENT_ACCOUNT_TYPES = ['investment', 'brokerage'];
const INVESTMENT_TRANSACTION_LOOKBACK_DAYS = 730;
const TRANSACTION_SYNC_CURSOR_RETRY_LIMIT = 3;
const STALE_PENDING_TRANSACTION_AGE_DAYS = 7;
const AUTHORITATIVE_PENDING_ABSENCE_AGE_DAYS = 14;
const PROVIDER_SNAPSHOT_MAX_AGE_HOURS = 48;
const STALE_PENDING_TRANSACTION_BATCH_LIMIT = 100;

class BankLinkCursorChangedError extends Error {}
const LINKED_ACCOUNT_IDENTITY_CONSTRAINT = 'UQ_account_user_bank_link_external';

type PostgresError = {
  code?: string;
  constraint?: string;
};

export type StalePendingTransactionReconciliationResult = {
  candidateCount: number;
  reconciledCount: number;
  unresolvedCount: number;
  ambiguousCount: number;
};

function isLinkedAccountIdentityConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }

  const queryError = error as {
    code?: string;
    constraint?: string;
    driverError?: PostgresError;
  };
  const postgresError = queryError.driverError ?? queryError;

  return (
    postgresError.code === '23505' &&
    postgresError.constraint === LINKED_ACCOUNT_IDENTITY_CONSTRAINT
  );
}

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * Orchestrates bank account linking across multiple providers
 * Manages the lifecycle: initiation -> webhook -> completion
 */
@Injectable()
export class BankLinkService extends OwnedCrudService<
  BankLinkEntity,
  SanitizedBankLink,
  CreateBankLinkDto,
  UpdateBankLinkDto
> {
  protected readonly logger = new Logger(BankLinkService.name);
  protected readonly entityName = 'BankLink';
  protected readonly EntityClass = BankLinkEntity;

  constructor(
    @InjectRepository(BankLinkEntity)
    bankLinkRepository: Repository<BankLinkEntity>,
    private providerRegistry: ProviderRegistry,
    private webhookEventService: WebhookEventService,
    @InjectRepository(AccountEntity)
    private accountRepository: Repository<AccountEntity>,
    private eventEmitter: EventEmitter2,
    private userService: UserService,
    private transactionService: TransactionService,
    private investmentService: InvestmentService,
    private readonly health: BankLinkHealthService,
  ) {
    super(bankLinkRepository);
  }

  private async fetchWithConnectionHealth<T>(
    link: BankLinkEntity,
    fetch: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fetch();
    } catch (error) {
      try {
        await this.health.recordSyncFailure(link, error);
      } catch {
        this.logger.warn(
          { bankLinkId: link.id },
          'Unable to record connection failure',
        );
      }
      throw error;
    }
  }

  protected applyUpdate(entity: BankLinkEntity, dto: UpdateBankLinkDto): void {
    if (dto.providerName !== undefined) {
      entity.providerName = dto.providerName;
    }
    if (dto.authentication !== undefined) {
      entity.authentication = dto.authentication;
    }
    if (dto.accountIds !== undefined) {
      entity.accountIds = dto.accountIds;
    }
  }

  /**
   * Step 1: Initiate bank account linking
   * Creates a pending webhook event and returns link info for frontend
   *
   * For webhook-based providers (Plaid): Returns link URL, creates pending webhook
   * For immediate providers (crypto): Creates accounts immediately, returns empty response
   *
   * @param providerName - Provider to use (e.g., 'plaid', 'crypto')
   * @param userId - User initiating the link
   * @param redirectUri - Optional redirect after linking
   * @param walletAddress - Optional wallet address for crypto providers
   * @param network - Optional network for crypto providers
   * @returns Link information for frontend
   */
  async initiateLinking(
    providerName: string,
    userId: string,
    redirectUri?: string,
    walletAddress?: string,
    network?: string,
    bankLinkId?: string,
    convertAccountId?: string,
    reconnectAccountId?: string,
  ): Promise<InitiateLinkResponse> {
    this.logger.log(
      { providerName, userId, bankLinkId, convertAccountId },
      'Initiating link with provider',
    );

    if (
      reconnectAccountId &&
      (!bankLinkId || providerName !== 'plaid' || convertAccountId)
    ) {
      throw new BadRequestException(
        'Account repair requires its existing Plaid connection',
      );
    }
    if (bankLinkId && convertAccountId) {
      throw new BadRequestException(
        'bankLinkId and convertAccountId cannot be used together',
      );
    }
    if (convertAccountId && providerName !== 'plaid') {
      throw new BadRequestException(
        'Manual account conversion is currently only supported for Plaid',
      );
    }

    // Get provider
    const provider = this.providerRegistry.getProvider(providerName);

    // If bankLinkId is provided, look up existing bank link for update mode
    let accessToken: string | undefined;
    if (bankLinkId) {
      const existingLink = await this.repository.findOne({
        where: { id: bankLinkId, userId, archivedAt: IsNull() },
      });
      if (!existingLink) {
        throw new Error(`Bank link not found: ${bankLinkId}`);
      }
      accessToken = existingLink.authentication?.accessToken as
        | string
        | undefined;
      this.logger.log(
        { bankLinkId },
        'Using existing bank link for update mode',
      );
    }

    let linkFlowContext: LinkFlowContext | undefined;
    if (bankLinkId) {
      const target = reconnectAccountId
        ? await this.accountRepository.findOne({
            where: {
              id: reconnectAccountId,
              userId,
              bankLinkId,
              archivedAt: IsNull(),
            },
          })
        : null;
      if (reconnectAccountId && !target)
        throw new NotFoundException('Account is not active on this connection');
      linkFlowContext = {
        mode: 'update-bank-link',
        bankLinkId,
        ...(target
          ? {
              target: {
                accountId: target.id,
                externalAccountId: target.externalAccountId,
              },
            }
          : {}),
      };
    }
    if (convertAccountId) {
      const accountToConvert = await this.accountRepository.findOne({
        where: { id: convertAccountId, userId, archivedAt: IsNull() },
      });
      if (!accountToConvert) {
        throw new NotFoundException(
          `Account with id ${convertAccountId} not found`,
        );
      }
      if (accountToConvert.bankLinkId) {
        throw new BadRequestException(
          `Account with id ${convertAccountId} is already linked`,
        );
      }
      if (accountToConvert.valuationMode === 'holdings') {
        throw new BadRequestException(
          `Account with id ${convertAccountId} is valued from holdings and cannot be linked`,
        );
      }

      linkFlowContext = {
        mode: 'convert-manual-account',
        convertAccountId,
      };
    }

    // Build provider user details
    // For crypto: use wallet params directly
    // For others: fetch existing provider-specific user details
    const providerUserDetails =
      walletAddress && network
        ? { walletAddress, network }
        : await this.userService.getProviderDetails(userId, providerName);

    // Call provider to get link URL/token
    const linkResponse = await provider.initiateLinking({
      userId,
      redirectUri,
      providerUserDetails,
      accessToken,
      singleAccountSelect: linkFlowContext?.mode === 'convert-manual-account',
    });

    // If provider returned updated user details, persist them
    if (linkResponse.updatedProviderUserDetails) {
      await this.userService.updateProviderDetails(
        userId,
        providerName,
        linkResponse.updatedProviderUserDetails,
      );
      this.logger.log(
        { userId, providerName },
        'Updated provider details for user',
      );
    }

    // Handle immediate account creation (crypto flow)
    if (linkResponse.immediateAccounts) {
      await this.createAccountsFromLinkCompletion(
        providerName,
        userId,
        linkResponse.immediateAccounts,
        this.getConversionContext(linkFlowContext),
      );
      // Return empty response (accounts created, no redirect needed)
      return {};
    }

    // Create pending webhook event to track this link request
    // The webhookId (e.g., link_token for Plaid) will be used to correlate the webhook callback
    if (linkResponse.webhookId) {
      await this.webhookEventService.createPending(
        linkResponse.webhookId,
        providerName,
        userId,
        linkResponse.expiresAt,
        linkFlowContext,
      );
      this.logger.log(
        { webhookId: linkResponse.webhookId },
        'Created pending webhook event',
      );
    }

    return linkResponse;
  }

  /**
   * Create BankLinks and Accounts from link completion responses
   * Used for both webhook-based and immediate linking flows
   */
  private async createAccountsFromLinkCompletion(
    providerName: string,
    userId: string,
    linkCompletionResponses: LinkCompletionResponse[],
    conversionContext?: LinkConversionContext,
  ): Promise<void> {
    this.logger.log(
      { providerName, userId, responseCount: linkCompletionResponses.length },
      'Creating accounts from link completion',
    );

    if (conversionContext) {
      await this.convertManualAccountFromLinkCompletion(
        providerName,
        userId,
        linkCompletionResponses,
        conversionContext,
      );
      return;
    }

    const savedBankLinks: BankLinkEntity[] = [];

    // Link reactivation and account creation must commit together under the
    // lifecycle lock, so final-account archiving cannot race link completion.
    for (const response of linkCompletionResponses) {
      const bankLink = await this.repository.manager.transaction(
        async (manager) => {
          const link = await this.saveBankLinkFromLinkCompletionResponse(
            providerName,
            userId,
            response,
            manager.getRepository(BankLinkEntity),
          );
          await this.upsertAccountsFromAPI(
            response.accounts,
            new Map(response.accounts.map((a) => [a.accountId, link.id])),
            userId,
            manager.getRepository(AccountEntity),
          );
          return link;
        },
      );
      savedBankLinks.push(bankLink);
    }

    // Trigger initial transaction sync for each new bank link
    const provider = this.providerRegistry.getProvider(providerName);
    if (provider.syncTransactions) {
      const syncResults = await Promise.allSettled(
        savedBankLinks.map((bankLink) =>
          this.syncTransactions(bankLink.id, userId),
        ),
      );
      syncResults.forEach((result, index) => {
        if (result.status === 'rejected') {
          this.logger.error(
            {
              bankLinkId: savedBankLinks[index].id,
              error: String(result.reason),
            },
            'Failed initial transaction sync for new bank link',
          );
        }
      });
    }

    if (provider.syncInvestmentHoldings) {
      const holdingsResults = await Promise.allSettled(
        savedBankLinks.map((bankLink) =>
          this.syncInvestmentHoldings(bankLink.id, userId),
        ),
      );
      holdingsResults.forEach((result, index) => {
        if (result.status === 'rejected') {
          this.logger.error(
            {
              bankLinkId: savedBankLinks[index].id,
              error: String(result.reason),
            },
            'Failed initial investment holdings sync for new bank link',
          );
        }
      });
    }

    if (provider.syncInvestmentTransactions) {
      const investmentTransactionResults = await Promise.allSettled(
        savedBankLinks.map((bankLink) =>
          this.syncInvestmentTransactions(bankLink.id, userId),
        ),
      );
      investmentTransactionResults.forEach((result, index) => {
        if (result.status === 'rejected') {
          this.logger.error(
            {
              bankLinkId: savedBankLinks[index].id,
              error: String(result.reason),
            },
            'Failed initial investment transaction sync for new bank link',
          );
        }
      });
    }
  }

  /**
   * Handle webhook from provider
   * Routes to appropriate handler based on webhook type:
   * - Update webhooks (DEFAULT_UPDATE): Trigger account sync for existing bank links
   * - Link completion webhooks (SESSION_FINISHED): Finalize new bank link setup
   *
   * @param providerName - Provider sending webhook
   * @param rawBody - Raw webhook body as string (for signature verification)
   * @param headers - HTTP headers from the request
   * @param parsedPayload - Parsed webhook body
   */
  async handleWebhook(
    providerName: string,
    rawBody: string,
    headers: Record<string, string>,
    parsedPayload: Record<string, any>,
  ): Promise<void> {
    this.logger.log(
      {
        providerName,
        webhookType: parsedPayload.webhook_type as string | undefined,
        webhookCode: parsedPayload.webhook_code as string | undefined,
        itemId: parsedPayload.item_id as string | undefined,
      },
      'Received webhook from provider',
    );

    const provider = this.providerRegistry.getProvider(providerName);

    // Verify webhook signature before processing
    const isValid = await provider.verifyWebhook(rawBody, headers);
    if (!isValid) {
      this.logger.warn({ providerName }, 'Webhook verification failed');
      throw new UnauthorizedException('Invalid webhook signature');
    }
    this.logger.log({ providerName }, 'Webhook verified successfully');

    // Route to appropriate handler based on webhook type

    // 1. Check for status webhooks (ERROR, LOGIN_REPAIRED, etc.)
    if (provider.parseStatusWebhook) {
      const statusInfo = provider.parseStatusWebhook(parsedPayload);
      if (statusInfo) {
        await this.handleStatusWebhook(statusInfo, parsedPayload);
        return;
      }
    }

    // 2. Check for update webhooks (DEFAULT_UPDATE)
    if (provider.parseUpdateWebhook) {
      const updateInfo = provider.parseUpdateWebhook(parsedPayload);
      if (updateInfo) {
        await this.handleUpdateWebhook(updateInfo, parsedPayload);
        return;
      }
    }

    // 3. Check for link completion webhooks (SESSION_FINISHED)
    if (provider.parseLinkCompletionWebhook) {
      const linkInfo = provider.parseLinkCompletionWebhook(parsedPayload);
      if (linkInfo) {
        await this.handleLinkCompletionWebhook(
          providerName,
          provider,
          linkInfo.linkToken,
          parsedPayload,
        );
        return;
      }
    }

    this.logger.log(
      {
        providerName,
        webhookType: parsedPayload.webhook_type as string | undefined,
        webhookCode: parsedPayload.webhook_code as string | undefined,
      },
      'Webhook not a processable type, skipping',
    );
  }

  /**
   * Handle update webhooks (e.g., Plaid DEFAULT_UPDATE for transactions/investments)
   * Triggers account sync for the bank link associated with the item
   * Includes time-based deduplication to prevent redundant syncs from webhook retries
   */
  private async handleUpdateWebhook(
    updateInfo: {
      itemId: string;
      type: string;
    },
    parsedPayload: Record<string, any>,
  ): Promise<void> {
    this.logger.log(
      { type: updateInfo.type, itemId: updateInfo.itemId },
      'Processing update webhook',
    );

    const bankLink = await this.findByPlaidItemId(updateInfo.itemId);
    if (!bankLink) {
      this.logger.warn(
        { itemId: updateInfo.itemId },
        'No bank link found for item',
      );
      return;
    }

    // Deduplicate using composite key with 5-minute window
    const baseWebhookId = `plaid:${updateInfo.type}:DEFAULT_UPDATE:${updateInfo.itemId}`;
    const result = await this.webhookEventService.processWebhookOnce(
      baseWebhookId,
      'plaid',
      bankLink.userId,
      parsedPayload,
      async () => {
        await this.syncAccounts(bankLink.id, bankLink.userId);
        this.logger.log(
          { bankLinkId: bankLink.id },
          'Synced accounts for bank link',
        );

        if (updateInfo.type === 'HOLDINGS') {
          await this.syncInvestmentHoldings(bankLink.id, bankLink.userId);
          this.logger.log(
            { bankLinkId: bankLink.id },
            'Synced investment holdings for bank link',
          );
        }

        if (updateInfo.type === 'INVESTMENTS_TRANSACTIONS') {
          await this.syncInvestmentTransactions(bankLink.id, bankLink.userId);
          this.logger.log(
            { bankLinkId: bankLink.id },
            'Synced investment transactions for bank link',
          );
        }

        if (updateInfo.type === 'TRANSACTIONS') {
          await this.syncTransactions(bankLink.id, bankLink.userId);
          this.logger.log(
            { bankLinkId: bankLink.id },
            'Synced transactions for bank link',
          );
        }
      },
      5 * 60 * 1000, // 5 minutes
    );

    if (!result.processed) {
      this.logger.log(
        { baseWebhookId, reason: result.reason },
        'Skipping duplicate update webhook',
      );
    }
  }

  /**
   * Handle status webhooks (e.g., Plaid ITEM webhooks: ERROR, LOGIN_REPAIRED, etc.)
   * Updates bank link status, statusDate, and statusBody fields
   * Optionally triggers account sync (e.g., after LOGIN_REPAIRED)
   * Includes time-based deduplication to prevent redundant updates from webhook retries
   */
  private async handleStatusWebhook(
    statusInfo: {
      itemId: string;
      webhookCode: string;
      status: 'OK' | 'ERROR' | 'PENDING_REAUTH';
      statusBody: Record<string, any> | null;
      shouldSync: boolean;
    },
    parsedPayload: Record<string, any>,
  ): Promise<void> {
    this.logger.log(
      { webhookCode: statusInfo.webhookCode, itemId: statusInfo.itemId },
      'Processing ITEM status webhook',
    );

    const bankLink = await this.findByPlaidItemId(statusInfo.itemId);
    if (!bankLink) {
      this.logger.warn(
        { itemId: statusInfo.itemId },
        'No bank link found for item',
      );
      return;
    }

    // Deduplicate using composite key with 1-minute window
    const baseWebhookId = `plaid:ITEM:${statusInfo.webhookCode}:${statusInfo.itemId}`;
    const result = await this.webhookEventService.processWebhookOnce(
      baseWebhookId,
      'plaid',
      bankLink.userId,
      parsedPayload,
      async () => {
        if (statusInfo.status === 'OK' && statusInfo.shouldSync) {
          await this.completeBankLinkUpdate(bankLink.id, bankLink.userId);
          return;
        }
        const previousStatus = bankLink.status;
        let statusBody = statusInfo.statusBody;
        const provider = this.providerRegistry.getProvider(
          bankLink.providerName,
        );
        if (statusInfo.status !== 'OK' && provider.getConnectionDiagnostics) {
          try {
            const diagnostics = await provider.getConnectionDiagnostics(
              bankLink.authentication,
            );
            const meaningfulDiagnostics = Object.fromEntries(
              Object.entries(diagnostics).filter(
                ([, value]) => value !== null && value !== undefined,
              ),
            );
            statusBody = { ...statusBody, ...meaningfulDiagnostics };
          } catch (error) {
            this.logger.warn(
              {
                bankLinkId: bankLink.id,
                error: error instanceof Error ? error.message : String(error),
              },
              'Failed to enrich bank link status with provider diagnostics',
            );
          }
        }

        const statusDate = new Date();
        await this.repository.update(
          { id: bankLink.id, userId: bankLink.userId },
          {
            status: statusInfo.status,
            statusDate,
            statusBody,
            health: null,
            healthCheckedAt: null,
            healthCheckStartedAt: null,
          },
        );
        this.logger.log(
          { bankLinkId: bankLink.id, status: statusInfo.status },
          'Updated bank link status',
        );

        if (
          statusInfo.status !== 'OK' &&
          previousStatus !== statusInfo.status
        ) {
          this.eventEmitter.emit(
            BankLinkEvents.NEEDS_ATTENTION,
            new BankLinkNeedsAttentionEvent(
              bankLink.userId,
              bankLink.id,
              bankLink.providerName,
              bankLink.institutionName,
              statusInfo.status,
              statusBody,
              statusDate.toISOString(),
              (
                await this.accountRepository.find({
                  where: {
                    bankLinkId: bankLink.id,
                    userId: bankLink.userId,
                    archivedAt: IsNull(),
                  },
                })
              ).map(
                (account) =>
                  account.customName ?? account.name ?? 'Linked account',
              ),
            ),
          );
        }

        if (statusInfo.shouldSync) {
          this.logger.log(
            { webhookCode: statusInfo.webhookCode, bankLinkId: bankLink.id },
            'Triggering account sync after status webhook',
          );
          await this.syncAccounts(bankLink.id, bankLink.userId);
        }
      },
      1 * 60 * 1000, // 1 minute
    );

    if (!result.processed) {
      this.logger.log(
        { baseWebhookId, reason: result.reason },
        'Skipping duplicate status webhook',
      );
    }
  }

  /**
   * Handle link completion webhooks (e.g., Plaid SESSION_FINISHED)
   * Creates new bank links and accounts from the provider response
   */
  private async handleLinkCompletionWebhook(
    providerName: string,
    provider: IBankLinkProvider,
    webhookId: string,
    parsedPayload: Record<string, any>,
  ): Promise<void> {
    this.logger.log({ webhookId }, 'Processing link completion webhook');

    // Look up pending webhook event by webhookId to get userId
    const pendingEvent =
      await this.webhookEventService.findPendingByWebhookId(webhookId);
    if (!pendingEvent) {
      this.logger.warn(
        { webhookId },
        'No pending webhook event found. Either already processed, expired, or initiation was never called.',
      );
      return;
    }

    const userId = pendingEvent.userId;
    const linkFlowContext = this.parseLinkFlowContext(pendingEvent.context);
    this.logger.log({ webhookId, userId }, 'Found pending webhook event');

    try {
      if (linkFlowContext?.mode === 'update-bank-link') {
        await this.completeBankLinkUpdate(
          linkFlowContext.bankLinkId,
          userId,
          linkFlowContext,
        );
        await this.webhookEventService.markCompleted(webhookId, parsedPayload);
        this.logger.log(
          { webhookId, bankLinkId: linkFlowContext.bankLinkId },
          'Bank link update completed',
        );
        return;
      }

      if (!provider.processLinkCompletion) {
        this.logger.warn(
          { providerName },
          'Provider does not support processLinkCompletion',
        );
        await this.webhookEventService.markFailed(
          webhookId,
          'Provider does not support processLinkCompletion',
          parsedPayload,
        );
        return;
      }

      const linkCompletionResponses =
        await provider.processLinkCompletion(parsedPayload);

      // Use shared method to create bank links and accounts
      await this.createAccountsFromLinkCompletion(
        providerName,
        userId,
        linkCompletionResponses,
        this.getConversionContext(linkFlowContext),
      );

      // Mark webhook event as completed
      await this.webhookEventService.markCompleted(webhookId, parsedPayload);
      this.logger.log({ webhookId }, 'Webhook processing completed');
    } catch (error) {
      // Mark webhook event as failed
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      await this.webhookEventService.markFailed(
        webhookId,
        errorMessage,
        parsedPayload,
      );
      this.logger.error(
        { webhookId, error: errorMessage },
        'Webhook processing failed',
      );
      throw error;
    }
  }

  /**
   * Sync accounts for all bank links for a user
   *
   * @param userId - ID of the user whose bank links to sync
   * @returns Updated accounts from all bank links
   */
  async syncAllAccounts(userId: string): Promise<Account[]> {
    this.logger.log({ userId }, 'Syncing accounts for all bank links');

    const bankLinks = await this.repository.find({
      where: { userId, archivedAt: IsNull() },
    });
    this.logger.log({ count: bankLinks.length }, 'Found bank links to sync');

    const results = await Promise.allSettled(
      bankLinks.map((bankLink) => this.syncAccounts(bankLink.id, userId)),
    );

    const allAccounts: Account[] = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        allAccounts.push(...result.value);
      } else {
        this.logger.error(
          { bankLinkId: bankLinks[index].id, error: String(result.reason) },
          'Failed to sync accounts for bank link',
        );
      }
    });

    this.logger.log({ count: allAccounts.length }, 'Synced accounts total');
    return allAccounts;
  }

  /**
   * Sync transactions for all bank links for a user
   * Used to backfill transactions for existing Plaid links that were created
   * before transaction sync was implemented
   *
   * @param userId - ID of the user whose bank links to sync transactions for
   * @returns Counts of synced and failed bank links
   */
  async syncAllTransactions(
    userId: string,
  ): Promise<{ synced: number; failed: number }> {
    this.logger.log({ userId }, 'Syncing transactions for all bank links');

    const bankLinks = await this.repository.find({
      where: { userId, archivedAt: IsNull() },
    });
    this.logger.log(
      { count: bankLinks.length },
      'Found bank links for transaction sync',
    );

    let synced = 0;
    let failed = 0;

    const results = await Promise.allSettled(
      bankLinks.map((bankLink) => this.syncTransactions(bankLink.id, userId)),
    );

    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        synced++;
      } else {
        failed++;
        this.logger.error(
          {
            bankLinkId: bankLinks[index].id,
            error: String(result.reason),
          },
          'Failed to sync transactions for bank link',
        );
      }
    });

    this.logger.log(
      { synced, failed, total: bankLinks.length },
      'Transaction sync complete for all bank links',
    );
    return { synced, failed };
  }

  async syncAllInvestmentHoldings(
    userId: string,
  ): Promise<{ synced: number; failed: number; skipped: number }> {
    this.logger.log(
      { userId },
      'Syncing investment holdings for all bank links',
    );

    const bankLinks = await this.repository.find({
      where: { userId, archivedAt: IsNull() },
    });

    let synced = 0;
    let failed = 0;
    let skipped = 0;

    const results = await Promise.allSettled(
      bankLinks.map(async (bankLink) => {
        const provider = this.providerRegistry.getProvider(
          bankLink.providerName,
        );
        if (!provider.syncInvestmentHoldings) {
          return { skipped: true };
        }

        const hasInvestmentAccounts = await this.hasInvestmentAccounts(
          userId,
          bankLink.id,
        );
        if (!hasInvestmentAccounts) {
          this.logger.log(
            { bankLinkId: bankLink.id },
            'Bank link has no investment accounts, skipping holdings sync',
          );
          return { skipped: true };
        }

        await this.syncInvestmentHoldings(bankLink.id, userId);
        return { skipped: false };
      }),
    );

    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        if (result.value.skipped) {
          skipped++;
        } else {
          synced++;
        }
      } else {
        failed++;
        this.logger.error(
          {
            bankLinkId: bankLinks[index].id,
            error: String(result.reason),
          },
          'Failed to sync investment holdings for bank link',
        );
      }
    });

    this.logger.log(
      { synced, failed, skipped, total: bankLinks.length },
      'Investment holdings sync complete for all bank links',
    );

    return { synced, failed, skipped };
  }

  async syncAllInvestmentTransactions(
    userId: string,
  ): Promise<{ synced: number; failed: number; skipped: number }> {
    this.logger.log(
      { userId },
      'Syncing investment transactions for all bank links',
    );

    const bankLinks = await this.repository.find({
      where: { userId, archivedAt: IsNull() },
    });

    let synced = 0;
    let failed = 0;
    let skipped = 0;

    const results = await Promise.allSettled(
      bankLinks.map(async (bankLink) => {
        const provider = this.providerRegistry.getProvider(
          bankLink.providerName,
        );
        if (!provider.syncInvestmentTransactions) {
          return { skipped: true };
        }

        const hasInvestmentAccounts = await this.hasInvestmentAccounts(
          userId,
          bankLink.id,
        );
        if (!hasInvestmentAccounts) {
          this.logger.log(
            { bankLinkId: bankLink.id },
            'Bank link has no investment accounts, skipping investment transaction sync',
          );
          return { skipped: true };
        }

        await this.syncInvestmentTransactions(bankLink.id, userId);
        return { skipped: false };
      }),
    );

    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        if (result.value.skipped) {
          skipped++;
        } else {
          synced++;
        }
      } else {
        failed++;
        this.logger.error(
          {
            bankLinkId: bankLinks[index].id,
            error: String(result.reason),
          },
          'Failed to sync investment transactions for bank link',
        );
      }
    });

    this.logger.log(
      { synced, failed, skipped, total: bankLinks.length },
      'Investment transaction sync complete for all bank links',
    );

    return { synced, failed, skipped };
  }

  /**
   * Sync accounts for a bank link by fetching latest data from the provider
   *
   * @param bankLinkId - The ID of the bank link to sync
   * @param userId - ID of the user who owns this bank link
   * @returns Updated accounts
   */
  async syncAccounts(
    bankLinkId: string,
    userId: string,
    reconnect?: LinkUpdateContext,
  ): Promise<Account[]> {
    // Get bank link entity (scoped by userId)
    const bankLink = await this.repository.findOne({
      where: { id: bankLinkId, userId, archivedAt: IsNull() },
    });
    if (!bankLink) {
      throw new Error(`Bank link not found: ${bankLinkId}`);
    }

    this.logger.log(
      {
        bankLinkId,
        userId,
        providerName: bankLink.providerName,
        institutionName: bankLink.institutionName,
      },
      'Starting account sync for bank link',
    );

    // Get provider
    const provider = this.providerRegistry.getProvider(bankLink.providerName);

    // Fetch accounts and institution info from provider
    return this.fetchWithConnectionHealth(bankLink, async () => {
      const { accounts: apiAccounts, institution } = await provider.getAccounts(
        bankLink.authentication,
      );
      this.logger.log(
        { count: apiAccounts.length, providerName: bankLink.providerName },
        'Fetched accounts from provider',
      );

      return this.applyAccountSyncWithLifecycleLock(
        bankLinkId,
        userId,
        apiAccounts,
        institution,
        bankLink,
        reconnect,
      );
    });
  }

  private async applyAccountSyncWithLifecycleLock(
    bankLinkId: string,
    userId: string,
    apiAccounts: APIAccount[],
    institution?: { id?: string | null; name?: string | null },
    fetchedLink?: BankLinkEntity,
    reconnect?: LinkUpdateContext,
  ): Promise<Account[]> {
    const queryRunner = this.repository.manager.connection.createQueryRunner();
    await queryRunner.connect();
    let lockAcquired = false;
    try {
      await queryRunner.query(BANK_LINK_LIFECYCLE_LOCK_SQL, [bankLinkId]);
      lockAcquired = true;
      const bankLinkRepository =
        queryRunner.manager.getRepository(BankLinkEntity);
      const accountRepository =
        queryRunner.manager.getRepository(AccountEntity);
      const bankLink = await bankLinkRepository.findOne({
        where: { id: bankLinkId, userId, archivedAt: IsNull() },
      });
      if (!bankLink) {
        throw new Error(`Bank link not found: ${bankLinkId}`);
      }

      if (
        bankLink.disconnectRequestedAt ||
        bankLink.disconnectedAt ||
        (fetchedLink &&
          (bankLink.authentication.accessToken !==
            fetchedLink.authentication.accessToken ||
            bankLink.statusDate?.getTime() !==
              fetchedLink.statusDate?.getTime()))
      ) {
        throw new BadRequestException(
          'The connection changed while checking accounts. Try again.',
        );
      }
      if (reconnect && bankLink.providerName === 'plaid') {
        if (reconnect.bankLinkId !== bankLink.id)
          throw new BadRequestException('Reconnect connection mismatch');
        const existing = await accountRepository.find({
          where: { userId, bankLinkId },
        });
        const replacement = resolveReconnectAccountReplacement(
          existing,
          apiAccounts.map((account) => account.accountId),
          reconnect.target,
        );
        if (replacement) {
          await queryRunner.manager.transaction(async (manager) => {
            const accountRepo = manager.getRepository(AccountEntity);
            const result = await accountRepo.update(
              {
                id: replacement.accountId,
                userId,
                bankLinkId,
                externalAccountId: replacement.previousId,
                archivedAt: IsNull(),
              },
              { externalAccountId: replacement.replacementId },
            );
            if (result.affected !== 1)
              throw new BadRequestException('Account changed during reconnect');
            await this.reconcileAccountIdsCache(
              bankLink,
              userId,
              manager.getRepository(BankLinkEntity),
              accountRepo,
            );
          });
          this.logger.log(
            { bankLinkId, accountId: replacement.accountId },
            'Reconciled account identity after verified reconnect',
          );
        }
      }
      await this.health.validateAccounts(
        bankLink,
        apiAccounts.map((account) => account.accountId),
      );

      // Update bank link institution info if changed
      if (institution) {
        const institutionId = institution.id ?? null;
        const institutionName = institution.name ?? null;
        if (
          bankLink.institutionId !== institutionId ||
          bankLink.institutionName !== institutionName
        ) {
          await bankLinkRepository.update(
            { id: bankLink.id, userId, archivedAt: IsNull() },
            { institutionId, institutionName },
          );
          bankLink.institutionId = institutionId;
          bankLink.institutionName = institutionName;
          this.logger.log(
            { bankLinkId, institutionName, institutionId },
            'Updated institution info for bank link',
          );
        }
      }

      // Create mapping of all external account IDs to this bank link ID
      const accountIdToBankLinkId = new Map<string, string>();
      apiAccounts.forEach((apiAccount) => {
        accountIdToBankLinkId.set(apiAccount.accountId, bankLink.id);
      });

      // Upsert accounts using shared method
      const savedAccounts = await this.upsertAccountsFromAPI(
        apiAccounts,
        accountIdToBankLinkId,
        bankLink.userId,
        accountRepository,
      );
      await this.reconcileAccountIdsCache(
        bankLink,
        userId,
        bankLinkRepository,
        accountRepository,
      );
      this.logger.log({ count: savedAccounts.length }, 'Synced accounts');

      return savedAccounts;
    } finally {
      try {
        if (lockAcquired) {
          await queryRunner.query(BANK_LINK_LIFECYCLE_UNLOCK_SQL, [bankLinkId]);
        }
      } finally {
        await queryRunner.release();
      }
    }
  }

  /**
   * Sync transactions for a bank link using the provider's cursor-based sync API
   * Fetches sync results, maps external account IDs to internal IDs, processes results,
   * and updates the stored cursor
   *
   * @param bankLinkId - The ID of the bank link to sync transactions for
   * @param userId - ID of the user who owns this bank link
   */
  async syncTransactions(bankLinkId: string, userId: string): Promise<void> {
    for (
      let attempt = 1;
      attempt <= TRANSACTION_SYNC_CURSOR_RETRY_LIMIT;
      attempt++
    ) {
      try {
        await this.syncTransactionsAtCurrentCursor(bankLinkId, userId);
        return;
      } catch (error) {
        const canRetry =
          error instanceof BankLinkCursorChangedError &&
          attempt < TRANSACTION_SYNC_CURSOR_RETRY_LIMIT;
        if (!canRetry) {
          throw error;
        }

        this.logger.warn(
          { bankLinkId, attempt },
          'Bank link cursor changed during transaction sync; refetching from the current cursor',
        );
      }
    }
  }

  async reconcileStalePendingTransactions(
    bankLinkId: string,
    userId: string,
  ): Promise<StalePendingTransactionReconciliationResult> {
    const queryRunner = this.repository.manager.connection.createQueryRunner();
    let connected = false;
    let lockAcquired = false;
    try {
      await queryRunner.connect();
      connected = true;
      const lockRows = (await queryRunner.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 1777503002)) AS acquired',
        [bankLinkId],
      )) as Array<{ acquired: boolean }>;
      lockAcquired = lockRows[0]?.acquired === true;
      if (!lockAcquired) {
        this.logger.log(
          { bankLinkId },
          'Skipping stale pending transaction reconciliation because another replica holds the bank-link lock',
        );
        return {
          candidateCount: 0,
          reconciledCount: 0,
          unresolvedCount: 0,
          ambiguousCount: 0,
        };
      }
      this.logger.log(
        { bankLinkId },
        'Acquired stale pending transaction reconciliation bank-link lock',
      );
      return await this.reconcileStalePendingTransactionsWithLock(
        bankLinkId,
        userId,
      );
    } finally {
      if (lockAcquired) {
        try {
          await queryRunner.query(
            'SELECT pg_advisory_unlock(hashtextextended($1, 1777503002))',
            [bankLinkId],
          );
          this.logger.log(
            { bankLinkId },
            'Released stale pending transaction reconciliation bank-link lock',
          );
        } catch (error) {
          this.logger.error(
            {
              bankLinkId,
              error: error instanceof Error ? error.message : String(error),
            },
            'Failed to explicitly release stale pending transaction reconciliation bank-link lock',
          );
        }
      }
      if (connected) {
        await queryRunner.release();
      }
    }
  }

  private async reconcileStalePendingTransactionsWithLock(
    bankLinkId: string,
    userId: string,
  ): Promise<StalePendingTransactionReconciliationResult> {
    const emptyResult: StalePendingTransactionReconciliationResult = {
      candidateCount: 0,
      reconciledCount: 0,
      unresolvedCount: 0,
      ambiguousCount: 0,
    };
    const bankLink = await this.repository.findOne({
      where: { id: bankLinkId, userId, archivedAt: IsNull() },
    });
    if (!bankLink) {
      throw new Error(`Bank link not found: ${bankLinkId}`);
    }

    const provider = this.providerRegistry.getProvider(bankLink.providerName);
    if (!provider.getPendingTransactionReconciliationSnapshot) {
      return emptyResult;
    }

    const accountMappings = await this.buildTransactionAccountMappings(
      bankLinkId,
      userId,
    );
    const externalAccountIdByInternalId = new Map<string, string>();
    for (const [
      externalAccountId,
      internalAccountId,
    ] of accountMappings.activeAccountIdMap) {
      externalAccountIdByInternalId.set(internalAccountId, externalAccountId);
    }
    const staleOnOrBefore = dayjs
      .utc()
      .subtract(STALE_PENDING_TRANSACTION_AGE_DAYS, 'day')
      .format('YYYY-MM-DD');
    const staleTransactions =
      await this.transactionService.findStalePendingProviderTransactions(
        userId,
        [...externalAccountIdByInternalId.keys()],
        staleOnOrBefore,
        STALE_PENDING_TRANSACTION_BATCH_LIMIT,
      );
    if (staleTransactions.length === 0) {
      return emptyResult;
    }

    const candidates = staleTransactions.flatMap((transaction) => {
      const externalAccountId = externalAccountIdByInternalId.get(
        transaction.internalAccountId,
      );
      return externalAccountId
        ? [
            {
              internalAccountId: transaction.internalAccountId,
              externalAccountId,
              pendingExternalTransactionId:
                transaction.pendingExternalTransactionId,
              providerDate: transaction.providerDate,
              localUpdatedAt: transaction.localUpdatedAt,
            },
          ]
        : [];
    });
    const candidateKeys = new Set(
      candidates.map(
        (candidate) =>
          `${candidate.externalAccountId}\u0000${candidate.pendingExternalTransactionId}`,
      ),
    );
    const snapshot = await provider.getPendingTransactionReconciliationSnapshot(
      bankLink.authentication,
      candidates,
      dayjs.utc().format('YYYY-MM-DD'),
    );
    const replacements = snapshot.replacements;
    const replacementsByPendingKey = new Map<
      string,
      Map<string, (typeof replacements)[number]>
    >();

    for (const replacement of replacements) {
      if (
        replacement.pending ||
        !replacement.pendingTransactionId ||
        !replacement.externalTransactionId
      ) {
        continue;
      }
      const pendingKey = `${replacement.accountId}\u0000${replacement.pendingTransactionId}`;
      if (!candidateKeys.has(pendingKey)) {
        continue;
      }
      const byPostedId =
        replacementsByPendingKey.get(pendingKey) ??
        new Map<string, (typeof replacements)[number]>();
      byPostedId.set(replacement.externalTransactionId, replacement);
      replacementsByPendingKey.set(pendingKey, byPostedId);
    }

    const unambiguousReplacements = [...replacementsByPendingKey.values()]
      .filter((byPostedId) => byPostedId.size === 1)
      .map((byPostedId) => [...byPostedId.values()][0]);
    const ambiguousCount = [...replacementsByPendingKey.values()].filter(
      (byPostedId) => byPostedId.size > 1,
    ).length;

    const lastSuccessfulUpdateMs = snapshot.lastSuccessfulUpdate
      ? Date.parse(snapshot.lastSuccessfulUpdate)
      : Number.NaN;
    const lastFailedUpdateMs = snapshot.lastFailedUpdate
      ? Date.parse(snapshot.lastFailedUpdate)
      : Number.NaN;
    const nowMs = Date.now();
    const itemSnapshotIsFresh =
      Number.isFinite(lastSuccessfulUpdateMs) &&
      lastSuccessfulUpdateMs <= nowMs + 5 * 60 * 1000 &&
      nowMs - lastSuccessfulUpdateMs <=
        PROVIDER_SNAPSHOT_MAX_AGE_HOURS * 60 * 60 * 1000 &&
      (!Number.isFinite(lastFailedUpdateMs) ||
        lastFailedUpdateMs <= lastSuccessfulUpdateMs) &&
      !snapshot.hasItemError;
    const presentCandidateKeys = new Set(snapshot.presentCandidateKeys);
    const eligibleExternalAccountIds = new Set(
      snapshot.eligibleExternalAccountIds,
    );
    const authoritativeAbsenceBefore = dayjs
      .utc()
      .subtract(AUTHORITATIVE_PENDING_ABSENCE_AGE_DAYS, 'day')
      .format('YYYY-MM-DD');
    const replacementPendingKeys = new Set(replacementsByPendingKey.keys());
    const authoritativeAbsenceRemovals = candidates.filter((candidate) => {
      const pendingKey = `${candidate.externalAccountId}\u0000${candidate.pendingExternalTransactionId}`;
      const localUpdatedAtMs = Date.parse(candidate.localUpdatedAt);
      return (
        snapshot.complete &&
        itemSnapshotIsFresh &&
        snapshot.startDate <= candidate.providerDate &&
        snapshot.endDate >= candidate.providerDate &&
        candidate.providerDate < authoritativeAbsenceBefore &&
        Number.isFinite(localUpdatedAtMs) &&
        lastSuccessfulUpdateMs > localUpdatedAtMs &&
        eligibleExternalAccountIds.has(candidate.externalAccountId) &&
        !presentCandidateKeys.has(pendingKey) &&
        !replacementPendingKeys.has(pendingKey)
      );
    });
    const authoritativeAbsenceRemovalIds = authoritativeAbsenceRemovals.map(
      (candidate) => candidate.pendingExternalTransactionId,
    );

    let authoritativeAbsenceDeletedCount = 0;
    if (
      unambiguousReplacements.length > 0 ||
      authoritativeAbsenceRemovalIds.length > 0
    ) {
      const processingResult = await this.transactionService.processSyncResults(
        userId,
        accountMappings.activeAccountIdMap,
        {
          added: unambiguousReplacements,
          modified: [],
          removed: authoritativeAbsenceRemovalIds,
          nextCursor: '',
          hasMore: false,
        },
        {
          authoritativePendingAbsenceRemovals: authoritativeAbsenceRemovals.map(
            (candidate) => ({
              internalAccountId: candidate.internalAccountId,
              externalTransactionId: candidate.pendingExternalTransactionId,
              expectedProviderDate: candidate.providerDate,
              expectedLocalUpdatedAt: candidate.localUpdatedAt,
              evidence: {
                schemaVersion: 1,
                bankLinkId,
                externalAccountId: candidate.externalAccountId,
                localUpdatedAt: candidate.localUpdatedAt,
                providerWindowStart: snapshot.startDate,
                providerWindowEnd: snapshot.endDate,
                providerLastSuccessfulUpdate: snapshot.lastSuccessfulUpdate,
              },
            }),
          ),
        },
      );
      authoritativeAbsenceDeletedCount =
        processingResult.authoritativeAbsenceDeletedCount;
    }

    const reconciledCount =
      unambiguousReplacements.length + authoritativeAbsenceDeletedCount;
    const result = {
      candidateCount: candidates.length,
      reconciledCount,
      unresolvedCount: candidates.length - reconciledCount,
      ambiguousCount,
    };
    const logContext = {
      bankLinkId,
      ...result,
      batchLimitReached:
        staleTransactions.length === STALE_PENDING_TRANSACTION_BATCH_LIMIT,
      explicitReplacementCount: unambiguousReplacements.length,
      authoritativeAbsenceRemovalCount: authoritativeAbsenceRemovalIds.length,
      authoritativeAbsenceDeletedCount,
      providerSnapshotComplete: snapshot.complete,
      providerSnapshotFresh: itemSnapshotIsFresh,
    };
    if (result.unresolvedCount > 0) {
      this.logger.warn(
        logContext,
        'Stale pending transactions remain unresolved after provider reconciliation',
      );
    } else {
      this.logger.log(
        logContext,
        'Reconciled stale pending transactions from provider evidence',
      );
    }

    return result;
  }

  private async syncTransactionsAtCurrentCursor(
    bankLinkId: string,
    userId: string,
  ): Promise<void> {
    const bankLink = await this.repository.findOne({
      where: { id: bankLinkId, userId, archivedAt: IsNull() },
    });
    if (!bankLink) {
      throw new Error(`Bank link not found: ${bankLinkId}`);
    }

    const provider = this.providerRegistry.getProvider(bankLink.providerName);
    if (!provider.syncTransactions) {
      this.logger.log(
        { providerName: bankLink.providerName },
        'Provider does not support transaction sync, skipping',
      );
      return;
    }

    const currentCursor = this.getTransactionCursor(bankLink);
    this.logger.log(
      {
        bankLinkId,
        hasCursor: !!currentCursor,
        providerName: bankLink.providerName,
      },
      'Starting transaction sync for bank link',
    );

    const syncResults = await this.fetchWithConnectionHealth(bankLink, () =>
      provider.syncTransactions!(bankLink.authentication, currentCursor),
    );
    let accountMappings = await this.buildTransactionAccountMappings(
      bankLinkId,
      userId,
    );
    let processableSyncResults = this.excludeArchivedAccountTransactions(
      syncResults,
      accountMappings.archivedExternalAccountIds,
      bankLinkId,
    );
    let unknownAccountIds = this.findUnknownTransactionAccountIds(
      accountMappings.activeAccountIdMap,
      processableSyncResults,
    );

    if (unknownAccountIds.length > 0) {
      this.logger.warn(
        { bankLinkId, unknownExternalAccountIds: unknownAccountIds },
        'Transaction sync references unknown accounts; refreshing accounts once',
      );
      await this.syncAccounts(bankLinkId, userId);
      accountMappings = await this.buildTransactionAccountMappings(
        bankLinkId,
        userId,
      );
      processableSyncResults = this.excludeArchivedAccountTransactions(
        syncResults,
        accountMappings.archivedExternalAccountIds,
        bankLinkId,
      );
      unknownAccountIds = this.findUnknownTransactionAccountIds(
        accountMappings.activeAccountIdMap,
        processableSyncResults,
      );
    }

    if (unknownAccountIds.length > 0) {
      throw new Error(
        `Transaction sync references unknown provider accounts after account refresh: ${unknownAccountIds.join(', ')}`,
      );
    }

    let lockedBankLink: BankLinkEntity | null = null;
    await this.transactionService.processSyncResults(
      userId,
      accountMappings.activeAccountIdMap,
      processableSyncResults,
      {
        beforeChanges: async (manager) => {
          const bankLinkRepository = manager.getRepository(BankLinkEntity);
          const currentBankLink = await bankLinkRepository.findOne({
            where: { id: bankLinkId, userId, archivedAt: IsNull() },
            lock: { mode: 'pessimistic_write' },
          });
          if (!currentBankLink) {
            throw new Error(`Bank link not found: ${bankLinkId}`);
          }
          if (this.getTransactionCursor(currentBankLink) !== currentCursor) {
            throw new BankLinkCursorChangedError(
              `Bank link cursor changed during sync: ${bankLinkId}`,
            );
          }
          lockedBankLink = currentBankLink;
        },
        beforeCommit: async (manager) => {
          if (!lockedBankLink) {
            throw new Error(`Bank link was not locked for sync: ${bankLinkId}`);
          }
          lockedBankLink.authentication = {
            ...lockedBankLink.authentication,
            nextCursor: syncResults.nextCursor,
          };
          lockedBankLink.lastTransactionsSyncAt = new Date();
          await manager.getRepository(BankLinkEntity).save(lockedBankLink);
        },
      },
    );

    this.logger.log(
      { bankLinkId, newCursor: syncResults.nextCursor },
      'Transaction sync completed, cursor updated',
    );
  }

  async syncInvestmentHoldings(
    bankLinkId: string,
    userId: string,
  ): Promise<InvestmentHoldingsSyncResult> {
    const bankLink = await this.repository.findOne({
      where: { id: bankLinkId, userId, archivedAt: IsNull() },
    });
    if (!bankLink) {
      throw new Error(`Bank link not found: ${bankLinkId}`);
    }

    const provider = this.providerRegistry.getProvider(bankLink.providerName);
    if (!provider.syncInvestmentHoldings) {
      this.logger.log(
        { providerName: bankLink.providerName },
        'Provider does not support investment holdings sync, skipping',
      );
      return {
        accounts: 0,
        securities: 0,
        holdings: 0,
        deletedStaleHoldings: 0,
      };
    }

    const hasInvestmentAccounts = await this.hasInvestmentAccounts(
      userId,
      bankLink.id,
    );
    if (!hasInvestmentAccounts) {
      this.logger.log(
        { bankLinkId },
        'Bank link has no investment accounts, skipping holdings sync',
      );
      return {
        accounts: 0,
        securities: 0,
        holdings: 0,
        deletedStaleHoldings: 0,
      };
    }

    this.logger.log(
      { bankLinkId, providerName: bankLink.providerName },
      'Starting investment holdings sync for bank link',
    );

    const syncToken = await this.investmentService.beginProviderSync(
      userId,
      bankLinkId,
      'holdings',
    );
    const holdingsResponse = await this.fetchWithConnectionHealth(
      bankLink,
      async () => {
        const response = await provider.syncInvestmentHoldings!(
          bankLink.authentication,
        );
        await this.health.validateAccounts(
          bankLink,
          response.externalAccountIds,
          true,
        );
        return response;
      },
    );
    const accountIdMap = await this.buildExternalAccountIdMap(
      userId,
      bankLink.id,
      holdingsResponse.externalAccountIds,
    );
    const snapshotDate = await this.getSnapshotDate(userId);
    const result = await this.investmentService.upsertPlaidHoldings(
      userId,
      accountIdMap,
      snapshotDate,
      holdingsResponse,
      syncToken,
    );

    this.logger.log(
      {
        bankLinkId,
        accountCount: result.accounts,
        securityCount: result.securities,
        holdingCount: result.holdings,
        deletedStaleHoldings: result.deletedStaleHoldings,
      },
      'Investment holdings sync completed',
    );

    return result;
  }

  async syncInvestmentTransactions(
    bankLinkId: string,
    userId: string,
  ): Promise<InvestmentTransactionsSyncResult> {
    const bankLink = await this.repository.findOne({
      where: { id: bankLinkId, userId, archivedAt: IsNull() },
    });
    if (!bankLink) {
      throw new Error(`Bank link not found: ${bankLinkId}`);
    }

    const provider = this.providerRegistry.getProvider(bankLink.providerName);
    if (!provider.syncInvestmentTransactions) {
      this.logger.log(
        { providerName: bankLink.providerName },
        'Provider does not support investment transaction sync, skipping',
      );
      return {
        accounts: 0,
        securities: 0,
        transactions: 0,
        skippedMissingAccount: 0,
      };
    }

    const hasInvestmentAccounts = await this.hasInvestmentAccounts(
      userId,
      bankLink.id,
    );
    if (!hasInvestmentAccounts) {
      this.logger.log(
        { bankLinkId },
        'Bank link has no investment accounts, skipping investment transaction sync',
      );
      return {
        accounts: 0,
        securities: 0,
        transactions: 0,
        skippedMissingAccount: 0,
      };
    }

    const { startDate, endDate } =
      await this.getInvestmentTransactionSyncWindow(userId);

    this.logger.log(
      { bankLinkId, providerName: bankLink.providerName, startDate, endDate },
      'Starting investment transaction sync for bank link',
    );

    const syncToken = await this.investmentService.beginProviderSync(
      userId,
      bankLinkId,
      'transactions',
    );
    const response = await this.fetchWithConnectionHealth(
      bankLink,
      async () => {
        const result = await provider.syncInvestmentTransactions!(
          bankLink.authentication,
          startDate,
          endDate,
        );
        await this.health.validateAccounts(
          bankLink,
          result.externalAccountIds,
          true,
        );
        return result;
      },
    );
    const accountIdMap = await this.buildExternalAccountIdMap(
      userId,
      bankLink.id,
      response.externalAccountIds,
    );
    const result =
      await this.investmentService.upsertPlaidInvestmentTransactions(
        userId,
        accountIdMap,
        response,
        syncToken,
      );

    this.logger.log(
      {
        bankLinkId,
        accountCount: result.accounts,
        securityCount: result.securities,
        transactionCount: result.transactions,
        skippedMissingAccount: result.skippedMissingAccount,
      },
      'Investment transaction sync completed',
    );

    return result;
  }

  /**
   * Upsert accounts from API responses - updates existing accounts or creates new ones
   *
   * @param apiAccounts - Accounts from the provider API
   * @param accountIdToBankLinkId - Map of external account ID to bank link ID
   * @param userId - ID of the user who owns these accounts
   * @returns Saved account domain objects
   */
  async upsertAccountsFromAPI(
    apiAccounts: APIAccount[],
    accountIdToBankLinkId: Map<string, string>,
    userId: string,
    accountRepository = this.accountRepository,
  ): Promise<Account[]> {
    if (apiAccounts.length === 0) {
      return [];
    }

    this.logger.log(
      {
        apiAccountCount: apiAccounts.length,
        accountIds: apiAccounts.map((a) => a.accountId),
        userId,
      },
      'Upserting accounts from API',
    );

    const accountInputs = apiAccounts.map((apiAccount) => {
      const bankLinkId = accountIdToBankLinkId.get(apiAccount.accountId);
      if (!bankLinkId) {
        throw new Error(
          `Bank link ID not found for account ${apiAccount.accountId}`,
        );
      }

      return {
        apiAccount,
        bankLinkId,
        identity: {
          userId,
          bankLinkId,
          externalAccountId: apiAccount.accountId,
        },
        identityKey: `${bankLinkId}:${apiAccount.accountId}`,
      };
    });
    const existingAccounts = await accountRepository.find({
      where: accountInputs.map(({ identity }) => identity),
    });
    const existingAccountMap = new Map(
      existingAccounts.map((account) => [
        `${account.bankLinkId}:${account.externalAccountId}`,
        account,
      ]),
    );
    const savedAccounts: AccountEntity[] = [];
    const createdAccountIds = new Set<string>();
    let existingAccountCount = 0;

    for (const {
      apiAccount,
      bankLinkId,
      identity,
      identityKey,
    } of accountInputs) {
      const dto = this.createAccountDtoFromAPIAccount(apiAccount, bankLinkId);
      let account = existingAccountMap.get(identityKey) ?? null;
      let created = false;

      if (!account) {
        const newAccount = AccountEntity.fromDto(dto, userId);
        try {
          const insertResult = await accountRepository.insert({
            userId: newAccount.userId,
            name: newAccount.name,
            customName: newAccount.customName,
            notes: newAccount.notes,
            mask: newAccount.mask,
            availableBalance: newAccount.availableBalance,
            currentBalance: newAccount.currentBalance,
            type: newAccount.type,
            subType: newAccount.subType,
            externalAccountId: newAccount.externalAccountId,
            rawApiAccount: newAccount.rawApiAccount,
            archivedAt: newAccount.archivedAt,
            bankLinkId: newAccount.bankLinkId,
          });
          Object.assign(
            newAccount,
            insertResult.identifiers[0],
            insertResult.generatedMaps?.[0],
          );
          if (!newAccount.id) {
            throw new Error(
              `Linked account ${apiAccount.accountId} was inserted without returning an ID`,
            );
          }
          account = newAccount;
          created = true;
        } catch (error: unknown) {
          if (!isLinkedAccountIdentityConflict(error)) {
            throw error;
          }

          this.logger.log(
            { bankLinkId, externalAccountId: apiAccount.accountId, userId },
            'Another sync created the linked account; using the existing row',
          );

          account = await accountRepository.findOne({ where: identity });
          if (!account) {
            throw new Error(
              `Concurrent linked account ${apiAccount.accountId} could not be loaded`,
            );
          }
        }
      }

      if (account.archivedAt) {
        this.logger.log(
          {
            accountId: account.id,
            externalAccountId: apiAccount.accountId,
          },
          'Skipping archived account during sync',
        );
        continue;
      }

      if (created) {
        createdAccountIds.add(account.id);
      } else {
        existingAccountCount += 1;

        // Capture old balance for logging
        const oldCurrentBalance = account.currentBalance;
        this.applyAccountDtoToEntity(account, dto);
        const newCurrentBalance = account.currentBalance;

        // Log if balance changed (compare amount values)
        if (oldCurrentBalance.amount !== newCurrentBalance.amount) {
          this.logger.log(
            {
              accountId: account.id,
              externalAccountId: apiAccount.accountId,
              oldBalance: {
                amount: oldCurrentBalance.amount,
                currency: oldCurrentBalance.currency,
              },
              newBalance: {
                amount: newCurrentBalance.amount,
                currency: newCurrentBalance.currency,
              },
            },
            'Account balance changed during sync',
          );
        }

        // Provider writes leave user-owned percentages untouched, even if they
        // changed after this sync loaded its account rows.
        const settings = {
          expectedValuePercent: account.expectedValuePercent,
          expectedTaxPercent: account.expectedTaxPercent,
        };
        const providerWrite = Object.assign(new AccountEntity(), account);
        Reflect.deleteProperty(providerWrite, 'expectedValuePercent');
        Reflect.deleteProperty(providerWrite, 'expectedTaxPercent');
        account = Object.assign(
          await accountRepository.save(providerWrite),
          settings,
        );
      }

      savedAccounts.push(account);
    }

    this.logger.log(
      {
        existingAccountCount,
        newAccountCount: createdAccountIds.size,
      },
      'Finished linked account upsert',
    );

    // Log event emission counts
    const createdCount = createdAccountIds.size;
    const updatedCount = savedAccounts.length - createdCount;
    this.logger.log({ createdCount, updatedCount }, 'Emitting account events');

    // Emit events for saved accounts
    savedAccounts.forEach((account) => {
      const accountObj = account.toObject();
      if (createdAccountIds.has(account.id)) {
        this.eventEmitter.emit(
          LinkedAccountEvents.CREATED,
          new LinkedAccountCreatedEvent(accountObj),
        );
      } else {
        this.eventEmitter.emit(
          LinkedAccountEvents.UPDATED,
          new LinkedAccountUpdatedEvent(accountObj),
        );
      }
    });

    return savedAccounts.map((account) => account.toObject());
  }

  private async hasInvestmentAccounts(
    userId: string,
    bankLinkId: string,
  ): Promise<boolean> {
    const account = await this.accountRepository.findOne({
      where: [
        { userId, bankLinkId, type: In(INVESTMENT_ACCOUNT_TYPES) },
        { userId, bankLinkId, subType: 'brokerage' },
      ],
    });

    return !!account;
  }

  private getTransactionCursor(bankLink: BankLinkEntity): string | undefined {
    const cursor: unknown = bankLink.authentication.nextCursor;
    return typeof cursor === 'string' ? cursor : undefined;
  }

  private async mergeBankLinkAuthentication(
    bankLinkId: string,
    userId: string,
    patch: Record<string, unknown>,
  ): Promise<BankLinkEntity> {
    return this.repository.manager.transaction(async (manager) => {
      const repository = manager.getRepository(BankLinkEntity);
      const bankLink = await repository.findOne({
        where: { id: bankLinkId, userId, archivedAt: IsNull() },
        lock: { mode: 'pessimistic_write' },
      });
      if (!bankLink) {
        throw new NotFoundException(`Bank link not found: ${bankLinkId}`);
      }
      bankLink.authentication = {
        ...bankLink.authentication,
        ...patch,
      };
      return repository.save(bankLink);
    });
  }

  private async buildActiveTransactionAccountIdMap(
    bankLinkId: string,
    userId: string,
    accountRepository = this.accountRepository,
  ): Promise<Map<string, string>> {
    const accounts = await accountRepository.find({
      where: {
        userId,
        bankLinkId,
        archivedAt: IsNull(),
      },
    });
    const accountIdMap = new Map<string, string>();
    accounts.forEach((account) => {
      if (account.externalAccountId) {
        accountIdMap.set(account.externalAccountId, account.id);
      }
    });

    this.logger.log(
      { bankLinkId, mappedAccounts: accountIdMap.size },
      'Built active relational account ID map for transaction sync',
    );
    return accountIdMap;
  }

  private async buildTransactionAccountMappings(
    bankLinkId: string,
    userId: string,
  ): Promise<{
    activeAccountIdMap: Map<string, string>;
    archivedExternalAccountIds: Set<string>;
  }> {
    const [activeAccountIdMap, archivedAccounts] = await Promise.all([
      this.buildActiveTransactionAccountIdMap(bankLinkId, userId),
      this.accountRepository.find({
        where: {
          userId,
          bankLinkId,
          archivedAt: Not(IsNull()),
        },
      }),
    ]);
    return {
      activeAccountIdMap,
      archivedExternalAccountIds: new Set(
        archivedAccounts.flatMap((account) =>
          account.externalAccountId ? [account.externalAccountId] : [],
        ),
      ),
    };
  }

  private excludeArchivedAccountTransactions(
    syncResults: TransactionSyncResponse,
    archivedExternalAccountIds: Set<string>,
    bankLinkId: string,
  ): TransactionSyncResponse {
    const added = syncResults.added.filter(
      (transaction) => !archivedExternalAccountIds.has(transaction.accountId),
    );
    const modified = syncResults.modified.filter(
      (transaction) => !archivedExternalAccountIds.has(transaction.accountId),
    );
    const ignoredCount =
      syncResults.added.length -
      added.length +
      (syncResults.modified.length - modified.length);
    if (ignoredCount > 0) {
      this.logger.log(
        { bankLinkId, ignoredCount },
        'Ignored provider transaction changes for intentionally archived accounts',
      );
    }
    return { ...syncResults, added, modified };
  }

  private findUnknownTransactionAccountIds(
    accountIdMap: Map<string, string>,
    syncResults: TransactionSyncResponse,
  ): string[] {
    return [
      ...new Set(
        [...syncResults.added, ...syncResults.modified]
          .map((transaction) => transaction.accountId)
          .filter((accountId) => !accountIdMap.has(accountId)),
      ),
    ];
  }

  private async reconcileAccountIdsCache(
    bankLink: BankLinkEntity,
    userId: string,
    bankLinkRepository = this.repository,
    accountRepository = this.accountRepository,
  ): Promise<void> {
    const activeAccountIds = [
      ...(
        await this.buildActiveTransactionAccountIdMap(
          bankLink.id,
          userId,
          accountRepository,
        )
      ).keys(),
    ].sort();
    const cachedAccountIds = [...bankLink.accountIds].sort();
    if (
      activeAccountIds.length === cachedAccountIds.length &&
      activeAccountIds.every(
        (accountId, index) => accountId === cachedAccountIds[index],
      )
    ) {
      return;
    }

    await bankLinkRepository.update(
      { id: bankLink.id, userId, archivedAt: IsNull() },
      { accountIds: activeAccountIds },
    );
    this.logger.log(
      { bankLinkId: bankLink.id, accountCount: activeAccountIds.length },
      'Reconciled bank link account ID cache from active relational accounts',
    );
  }

  private async buildExternalAccountIdMap(
    userId: string,
    bankLinkId: string,
    externalAccountIds: string[],
  ): Promise<Map<string, string>> {
    if (externalAccountIds.length === 0) {
      return new Map();
    }

    const accounts = await this.accountRepository.find({
      where: {
        externalAccountId: In(externalAccountIds),
        userId,
        bankLinkId,
      },
    });

    const accountIdMap = new Map<string, string>();
    accounts.forEach((account) => {
      if (account.externalAccountId) {
        accountIdMap.set(account.externalAccountId, account.id);
      }
    });

    this.logger.log(
      {
        bankLinkId,
        mappedAccounts: accountIdMap.size,
        totalExternalIds: externalAccountIds.length,
      },
      'Built account ID map for investment holdings sync',
    );

    return accountIdMap;
  }

  private async getSnapshotDate(userId: string): Promise<string> {
    const userTimezone = await this.userService.getTimezone(userId);
    return dayjs().tz(userTimezone).format('YYYY-MM-DD');
  }

  private async getInvestmentTransactionSyncWindow(
    userId: string,
  ): Promise<{ startDate: string; endDate: string }> {
    const userTimezone = await this.userService.getTimezone(userId);
    const end = dayjs().tz(userTimezone);
    return {
      startDate: end
        .subtract(INVESTMENT_TRANSACTION_LOOKBACK_DAYS, 'day')
        .format('YYYY-MM-DD'),
      endDate: end.format('YYYY-MM-DD'),
    };
  }

  /**
   * Find a bank link by Plaid item_id
   * Uses JSONB query to search within the authentication column
   *
   * @param itemId - Plaid item_id to search for
   * @returns BankLink entity or null if not found
   */
  private async findByPlaidItemId(
    itemId: string,
    includeArchived = false,
  ): Promise<BankLinkEntity | null> {
    const query = this.repository
      .createQueryBuilder('bankLink')
      .where('bankLink.providerName = :provider', { provider: 'plaid' })
      .andWhere(`"bankLink"."authentication"->>'itemId' = :itemId`, { itemId });
    if (!includeArchived) {
      query.andWhere('"bankLink"."archivedAt" IS NULL');
    }
    return query.getOne();
  }

  private parseLinkFlowContext(
    context?: Record<string, any> | null,
  ): LinkFlowContext | undefined {
    const target: unknown = context?.target;
    if (
      context?.mode === 'update-bank-link' &&
      typeof context.bankLinkId === 'string'
    ) {
      return {
        mode: 'update-bank-link',
        bankLinkId: context.bankLinkId,
        ...(typeof target === 'object' &&
        target !== null &&
        'accountId' in target &&
        typeof target.accountId === 'string' &&
        'externalAccountId' in target &&
        (typeof target.externalAccountId === 'string' ||
          target.externalAccountId === null)
          ? {
              target: {
                accountId: target.accountId,
                externalAccountId: target.externalAccountId,
              },
            }
          : {}),
      };
    }
    if (
      context?.mode === 'convert-manual-account' &&
      typeof context.convertAccountId === 'string'
    ) {
      return {
        mode: 'convert-manual-account',
        convertAccountId: context.convertAccountId,
      };
    }
    return undefined;
  }

  private getConversionContext(
    context?: LinkFlowContext,
  ): LinkConversionContext | undefined {
    return context?.mode === 'convert-manual-account' ? context : undefined;
  }

  private async completeBankLinkUpdate(
    bankLinkId: string,
    userId: string,
    reconnect?: LinkUpdateContext,
  ): Promise<void> {
    const bankLink = await this.repository.findOne({
      where: { id: bankLinkId, userId, archivedAt: IsNull() },
    });
    if (!bankLink) {
      throw new NotFoundException(`Bank link not found: ${bankLinkId}`);
    }

    if (reconnect) await this.syncAccounts(bankLinkId, userId, reconnect);
    else await this.syncAccounts(bankLinkId, userId);

    const result = await this.health.check(bankLinkId, userId, {
      afterReconnect: true,
    });
    if (
      result.health?.state === 'needs_attention' ||
      result.health?.state === 'unknown'
    ) {
      throw new BadRequestException(result.health.message);
    }
  }

  private async saveBankLinkFromLinkCompletionResponse(
    providerName: string,
    userId: string,
    response: LinkCompletionResponse,
    repository?: Repository<BankLinkEntity>,
  ): Promise<BankLinkEntity> {
    if (!repository) {
      return this.repository.manager.transaction((manager) =>
        this.saveBankLinkFromLinkCompletionResponse(
          providerName,
          userId,
          response,
          manager.getRepository(BankLinkEntity),
        ),
      );
    }

    const itemId = response.authentication.itemId as string | undefined;
    let bankLink: BankLinkEntity | null = null;

    if (itemId) {
      bankLink = await this.findByPlaidItemId(itemId, true);
    }

    if (bankLink) {
      await repository.manager.query(BANK_LINK_LIFECYCLE_TRANSACTION_LOCK_SQL, [
        bankLink.id,
      ]);
      const lockedBankLink = await repository.findOne({
        where: { id: bankLink.id, userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedBankLink) {
        throw new NotFoundException(`Bank link not found: ${bankLink.id}`);
      }
      bankLink = lockedBankLink;
      if (bankLink.disconnectRequestedAt || bankLink.disconnectedAt) {
        throw new ConflictException(
          'This bank connection is disconnected or disconnecting; link the bank again',
        );
      }
      this.logger.log(
        { bankLinkId: bankLink.id, itemId },
        'Found existing bank link, updating',
      );
      const mergedAccountIds = new Set([
        ...bankLink.accountIds,
        ...response.accounts.map((a) => a.accountId),
      ]);
      const nextCursor = this.getTransactionCursor(bankLink);
      const investmentTransactionsSync: unknown =
        bankLink.authentication.investmentTransactionsSync;
      bankLink.authentication = {
        ...response.authentication,
        ...(nextCursor ? { nextCursor } : {}),
        ...(investmentTransactionsSync ? { investmentTransactionsSync } : {}),
      };
      bankLink.status = 'OK';
      bankLink.statusDate = new Date();
      bankLink.statusBody = null;
      bankLink.archivedAt = null;
      bankLink.accountIds = Array.from(mergedAccountIds);
      if (response.institution?.id !== undefined) {
        bankLink.institutionId = response.institution.id ?? null;
      }
      if (response.institution?.name !== undefined) {
        bankLink.institutionName = response.institution.name ?? null;
      }
    } else {
      bankLink = BankLinkEntity.fromDto(
        {
          providerName,
          authentication: response.authentication,
          accountIds: response.accounts.map((a) => a.accountId),
          institutionId: response.institution?.id ?? null,
          institutionName: response.institution?.name ?? null,
        },
        userId,
      );
    }

    return repository.save(bankLink);
  }

  private async convertManualAccountFromLinkCompletion(
    providerName: string,
    userId: string,
    linkCompletionResponses: LinkCompletionResponse[],
    conversionContext: LinkConversionContext,
  ): Promise<void> {
    if (linkCompletionResponses.length !== 1) {
      throw new BadRequestException(
        'Conversion requires exactly one linked institution',
      );
    }

    const response = linkCompletionResponses[0];
    if (response.accounts.length !== 1) {
      throw new BadRequestException(
        'Conversion requires exactly one selected provider account',
      );
    }

    const apiAccount = response.accounts[0];

    const { bankLink, convertedAccount } =
      await this.repository.manager.transaction(async (manager) => {
        const bankLinkRepository = manager.getRepository(BankLinkEntity);
        const accountRepository = manager.getRepository(AccountEntity);
        const targetAccount = await accountRepository.findOne({
          where: {
            id: conversionContext.convertAccountId,
            userId,
            archivedAt: IsNull(),
          },
          lock: { mode: 'pessimistic_write' },
        });

        if (!targetAccount) {
          throw new NotFoundException(
            `Account with id ${conversionContext.convertAccountId} not found`,
          );
        }
        if (targetAccount.bankLinkId) {
          throw new BadRequestException(
            `Account with id ${conversionContext.convertAccountId} is already linked`,
          );
        }
        if (targetAccount.valuationMode === 'holdings') {
          throw new BadRequestException(
            `Account with id ${conversionContext.convertAccountId} is valued from holdings and cannot be linked`,
          );
        }

        const bankLink = await this.saveBankLinkFromLinkCompletionResponse(
          providerName,
          userId,
          response,
          bankLinkRepository,
        );

        const conflictingAccount = await accountRepository.findOne({
          where: {
            externalAccountId: apiAccount.accountId,
            userId,
          },
        });
        if (conflictingAccount && conflictingAccount.id !== targetAccount.id) {
          throw new ConflictException(
            `Provider account ${apiAccount.accountId} is already linked`,
          );
        }

        const dto = this.createAccountDtoFromAPIAccount(
          apiAccount,
          bankLink.id,
        );
        const existingCustomName = targetAccount.customName;
        const previousName = targetAccount.name;

        this.applyAccountDtoToEntity(targetAccount, dto);
        if (
          !existingCustomName &&
          previousName &&
          previousName !== apiAccount.name
        ) {
          targetAccount.customName = previousName;
        }

        const convertedAccount = await accountRepository.save(targetAccount);
        return { bankLink, convertedAccount };
      });

    this.eventEmitter.emit(
      LinkedAccountEvents.UPDATED,
      new LinkedAccountUpdatedEvent(convertedAccount.toObject()),
    );

    const provider = this.providerRegistry.getProvider(providerName);
    if (provider.syncTransactions) {
      await this.syncTransactions(bankLink.id, userId);
    }
    if (provider.syncInvestmentHoldings) {
      try {
        await this.syncInvestmentHoldings(bankLink.id, userId);
      } catch (error) {
        this.logger.error(
          {
            bankLinkId: bankLink.id,
            error: error instanceof Error ? error.message : String(error),
          },
          'Failed initial investment holdings sync for converted bank link',
        );
      }
    }
  }

  /**
   * Backfill item IDs for existing Plaid bank links that don't have them
   * Fetches item_id from Plaid API and updates the authentication JSONB
   *
   * @param userId - ID of the user whose bank links to update
   * @returns Number of bank links updated
   */
  async backfillPlaidItemIds(userId: string): Promise<number> {
    this.logger.log({ userId }, 'Starting backfill of Plaid item IDs');

    const plaidLinks = await this.repository.find({
      where: { providerName: 'plaid', userId, archivedAt: IsNull() },
    });

    const provider = this.providerRegistry.getProvider('plaid');
    if (!provider.getItemId) {
      throw new Error('Provider does not support getItemId');
    }

    // Filter out links that already have itemId
    const linksToUpdate = plaidLinks.filter((link) => {
      if (link.authentication.itemId) {
        this.logger.log(
          { bankLinkId: link.id },
          'Bank link already has itemId, skipping',
        );
        return false;
      }
      return true;
    });

    const results = await Promise.allSettled(
      linksToUpdate.map(async (link) => {
        if (!provider.getItemId) {
          throw new Error('Provider does not support getItemId');
        }
        const itemId: string = await provider.getItemId(link.authentication);
        await this.mergeBankLinkAuthentication(link.id, userId, { itemId });
        this.logger.log(
          { bankLinkId: link.id },
          'Backfilled itemId for bank link',
        );
        return link.id;
      }),
    );

    let updatedCount = 0;
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        updatedCount++;
      } else {
        this.logger.error(
          { bankLinkId: linksToUpdate[index].id, error: String(result.reason) },
          'Failed to backfill itemId for bank link',
        );
      }
    });

    this.logger.log(
      { updatedCount, totalCount: plaidLinks.length },
      'Backfill complete',
    );
    return updatedCount;
  }

  /**
   * Update webhook URLs for all bank links to use current API_DOMAIN
   * Only updates bank links whose providers support updateWebhookUrl
   *
   * @param userId - ID of the user whose bank links to update
   * @returns Counts of updated and failed bank links
   */
  async updateAllWebhookUrls(
    userId: string,
  ): Promise<{ updated: number; failed: number }> {
    this.logger.log({ userId }, 'Starting webhook URL update for bank links');

    const bankLinks = await this.repository.find({
      where: { userId, archivedAt: IsNull() },
    });
    this.logger.log(
      { count: bankLinks.length, userId },
      'Found bank links for webhook URL update',
    );

    let updated = 0;
    let failed = 0;

    const results = await Promise.allSettled(
      bankLinks.map(async (link) => {
        const provider = this.providerRegistry.getProvider(link.providerName);
        if (!provider.updateWebhookUrl) {
          this.logger.log(
            { bankLinkId: link.id, providerName: link.providerName },
            'Provider does not support updateWebhookUrl, skipping',
          );
          return { skipped: true };
        }

        await provider.updateWebhookUrl(link.authentication);
        this.logger.log(
          { bankLinkId: link.id, providerName: link.providerName },
          'Updated webhook URL for bank link',
        );
        return { skipped: false };
      }),
    );

    results.forEach((result, index) => {
      if (result.status === 'fulfilled') {
        if (!result.value.skipped) {
          updated++;
        }
      } else {
        failed++;
        this.logger.error(
          { bankLinkId: bankLinks[index].id, error: String(result.reason) },
          'Failed to update webhook URL for bank link',
        );
      }
    });

    this.logger.log(
      { updated, failed, total: bankLinks.length },
      'Webhook URL update complete',
    );
    return { updated, failed };
  }

  /**
   * Convert an APIAccount to a CreateAccountDto
   */
  private createAccountDtoFromAPIAccount(
    apiAccount: APIAccount,
    bankLinkId: string,
  ): CreateAccountDto {
    return {
      name: apiAccount.name,
      mask: apiAccount.mask,
      availableBalance: apiAccount.availableBalance,
      currentBalance: apiAccount.currentBalance,
      type: apiAccount.type,
      subType: apiAccount.subType,
      externalAccountId: apiAccount.accountId,
      rawApiAccount: apiAccount,
      bankLinkId,
    };
  }

  /**
   * Apply a CreateAccountDto to an existing AccountEntity
   */
  private applyAccountDtoToEntity(
    entity: AccountEntity,
    dto: CreateAccountDto,
  ): void {
    entity.name = dto.name;
    entity.mask = dto.mask ?? null;
    entity.availableBalance = BalanceColumns.fromMoneyWithSign(
      dto.availableBalance,
    );
    entity.currentBalance = BalanceColumns.fromMoneyWithSign(
      dto.currentBalance,
    );
    entity.type = dto.type;
    entity.subType = dto.subType;
    entity.externalAccountId = dto.externalAccountId ?? null;
    entity.rawApiAccount = dto.rawApiAccount ?? null;
    entity.bankLinkId = dto.bankLinkId ?? null;
  }
}
