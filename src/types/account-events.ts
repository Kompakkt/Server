import type { ObjectId } from 'mongodb';

export enum AccountEventType {
  emailChanged = 'email_changed',
  roleChanged = 'role_changed',
  flagsChanged = 'flags_changed',
  adminPasswordResetRequested = 'admin_password_reset_requested',
  sessionInvalidated = 'session_invalidated',
  accountRegistered = 'account_registered',
  onboardingCompleted = 'onboarding_completed',
  passwordResetRequested = 'password_reset_requested',
  passwordResetConfirmed = 'password_reset_confirmed',
  forgotUsernameRequested = 'forgot_username_requested',
  loginSucceeded = 'login_succeeded',
  accountDisabled = 'account_disabled',
  accountEnabled = 'account_enabled',
  accountLocked = 'account_locked',
  accountUnlocked = 'account_unlocked',
  ssoStrategyLinked = 'sso_strategy_linked',
  ssoStrategyUnlinked = 'sso_strategy_unlinked',
  ssoStrategyChanged = 'sso_strategy_changed',
  duplicateAccountsMerged = 'duplicate_accounts_merged',
  ownershipTransferred = 'ownership_transferred',
  membershipChanged = 'membership_changed',
  dataRequestHandled = 'data_request_handled',
  emailDeliveryIssue = 'email_delivery_issue',
  accountFlagged = 'account_flagged',
  accountReviewed = 'account_reviewed',
  emailChangeRequested = 'email_change_requested',
  emailChangeApproved = 'email_change_approved',
  adminActionReverted = 'admin_action_reverted',
}

export enum AccountEventSource {
  adminApi = 'admin-api',
  userApi = 'user-api',
  plugin = 'plugin',
  migration = 'migration',
  script = 'script',
}

export enum AccountEventActorKind {
  admin = 'admin',
  user = 'user',
  system = 'system',
}

export type AccountEventActor = {
  userId?: ObjectId;
  username?: string;
  kind: AccountEventActorKind;
};

export type AccountEventUser = {
  _id: ObjectId | string;
  username: string;
  fullname: string;
};

export type AccountEventDocument = {
  _id: ObjectId;
  userId: ObjectId;
  userSnapshot: {
    username: string;
    fullname: string;
  };
  eventType: AccountEventType;
  occurredAt: number;
  actor: AccountEventActor;
  source: AccountEventSource;
  reason?: string;
  ticketRef?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};
