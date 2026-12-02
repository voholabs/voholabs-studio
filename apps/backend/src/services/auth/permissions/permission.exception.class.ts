import { HttpException, HttpStatus } from '@nestjs/common';

export enum Sections {
  CHANNEL = 'channel',
  POSTS_PER_MONTH = 'posts_per_month',
  VIDEOS_PER_MONTH = 'videos_per_month',
  CLIPPING_MINUTES = 'clipping_minutes',
  TEAM_MEMBERS = 'team_members',
  COMMUNITY_FEATURES = 'community_features',
  FEATURED_BY_GITROOM = 'featured_by_gitroom',
  AI = 'ai',
  IMPORT_FROM_CHANNELS = 'import_from_channels',
  ADMIN = 'admin',
  WEBHOOKS = 'webhooks',
  TRIAL = 'trial',
  ONBOARDING = 'onboarding',
  TERMS = 'terms',
  // The agent brief: part of AI on a paid plan, and open to a pay-as-you-go
  // workspace (one that has topped up its wallet).
  BRIEF = 'brief',
  // The skills library: open on a paid plan, or after the first wallet top-up.
  SKILLS = 'skills',
  // Flows (the library and My flows): open on a paid plan, or with Plus.
  FLOWS = 'flows',
  AUTOMATIONS = 'automations',
}

export enum AuthorizationActions {
  Create = 'create',
  Read = 'read',
  Update = 'update',
  Delete = 'delete',
}

export class SubscriptionException extends HttpException {
  constructor(message: { section: Sections; action: AuthorizationActions }) {
    super(message, HttpStatus.PAYMENT_REQUIRED);
  }
}
