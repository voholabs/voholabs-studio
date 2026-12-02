// The trial caps, read when the table loads. Defaults are 10 accounts and 100
// posts a month. `trial.ts` exports them too.
export const trialMaxChannels = () =>
  process.env.TRIAL_MAX_CHANNELS ? Number(process.env.TRIAL_MAX_CHANNELS) : 10;

export const trialPostsPerMonth = () =>
  process.env.TRIAL_POSTS_PER_MONTH
    ? Number(process.env.TRIAL_POSTS_PER_MONTH)
    : 100;

export interface PricingInnerInterface {
  current: string;
  month_price: number;
  year_price: number;
  channel?: number;
  posts_per_month: number;
  team_members: boolean;
  community_features: boolean;
  featured_by_gitroom: boolean;
  ai: boolean;
  import_from_channels: boolean;
  image_generator?: boolean;
  image_generation_count: number;
  generate_videos: number;
  clipping_minutes: number;
  automation_runs: number; // comment automation runs a month, one run is one person answered on one post
  public_api: boolean;
  webhooks: number;
  autoPost: boolean;
  // Hard cap on everything an organization keeps in the media library.
  storage_mb: number;
}
export interface PricingInterface {
  [key: string]: PricingInnerInterface;
}
const freePlan: PricingInnerInterface = {
  current: 'FREE',
  month_price: 0,
  year_price: 0,
  // The free plan is the scheduler, without limits. What it leaves out is
  // everything that costs money per use.
  channel: 1000000,
  image_generation_count: 0,
  posts_per_month: 1000000,
  team_members: true,
  community_features: false,
  featured_by_gitroom: false,
  ai: false,
  import_from_channels: false,
  image_generator: false,
  // The scheduling API and the MCP are part of the free plan.
  public_api: true,
  // Webhooks only. Auto post shares this counter but asks for AI as well.
  webhooks: 30,
  autoPost: false,
  generate_videos: 0,
  storage_mb: 2048,
  clipping_minutes: 0,
  automation_runs: 0,
};

export const pricing: PricingInterface = {
  FREE: freePlan,
  STANDARD: {
    current: 'STANDARD',
    month_price: 29,
    year_price: 278,
    channel: 5,
    posts_per_month: 1000000,
    image_generation_count: 20,
    team_members: false,
    ai: true,
    community_features: false,
    featured_by_gitroom: false,
    import_from_channels: true,
    image_generator: false,
    public_api: true,
    webhooks: 2,
    autoPost: false,
    generate_videos: 3,
    storage_mb: 10240,
    clipping_minutes: 60,
    automation_runs: 1000,
  },
  TEAM: {
    current: 'TEAM',
    month_price: 39,
    year_price: 374,
    channel: 10,
    posts_per_month: 1000000,
    image_generation_count: 100,
    community_features: true,
    team_members: true,
    featured_by_gitroom: true,
    ai: true,
    import_from_channels: true,
    image_generator: true,
    public_api: true,
    webhooks: 10,
    autoPost: true,
    generate_videos: 10,
    storage_mb: 25600,
    clipping_minutes: 120,
    automation_runs: 3000,
  },
  PRO: {
    current: 'PRO',
    month_price: 49,
    year_price: 470,
    channel: 30,
    posts_per_month: 1000000,
    image_generation_count: 300,
    community_features: true,
    team_members: true,
    featured_by_gitroom: true,
    ai: true,
    import_from_channels: true,
    image_generator: true,
    public_api: true,
    webhooks: 30,
    autoPost: true,
    generate_videos: 30,
    storage_mb: 51200,
    clipping_minutes: 300,
    automation_runs: 10000,
  },
  ULTIMATE: {
    current: 'ULTIMATE',
    month_price: 99,
    year_price: 950,
    channel: 100,
    posts_per_month: 1000000,
    image_generation_count: 500,
    community_features: true,
    team_members: true,
    featured_by_gitroom: true,
    ai: true,
    import_from_channels: true,
    image_generator: true,
    public_api: true,
    webhooks: 10000,
    autoPost: true,
    generate_videos: 60,
    storage_mb: 102400,
    clipping_minutes: 600,
    automation_runs: 30000,
  },
  // The base plan: the free plan's scheduler, paid for.
  BASE: {
    ...freePlan,
    current: 'BASE',
  },
  // The base plan while its Stripe trial runs, with the trial caps.
  TRIAL: {
    ...freePlan,
    current: 'TRIAL',
    channel: trialMaxChannels(),
    posts_per_month: trialPostsPerMonth(),
  },
};

// The most posts one connected account can have on one calendar day (UTC),
// scheduled or already published, on every plan and every way in (app, API,
// CLI, agents). A request that would take a channel past it is refused whole.
// Keeps a single account's output well inside what the networks treat as
// spam, which protects our access to them for everyone else.
export const MAX_POSTS_PER_CHANNEL_PER_DAY = 50;

export const postsPerChannelPerDayMessage = () =>
  `Rate limit: no more than ${MAX_POSTS_PER_CHANNEL_PER_DAY} posts a day for one account. Move some of them to another day.`;
