/**
 * Fill-in templates for the Pinterest SEO title tool (/pinterest-seo-title-generator):
 * fixed patterns with the user's keyword put in, and [brackets] for the details
 * only they know. No AI and no server call: it all runs in the browser.
 */
export const TEMPLATE_CATEGORIES = [
  'General',
  'Fashion & Style',
  'Home & DIY',
  'Food & Recipes',
  'Business & Marketing',
  'Travel & Lifestyle',
  'Tech & Digital',
] as const;

export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export interface PinTemplates {
  titles: string[];
  descriptions: string[];
  hashtags: string[];
}

/** Titles shown at a time; "Show other templates" moves to the next set. */
export const TITLES_PER_SET = 5;
const MAX_HASHTAGS = 8;

type Fill = (k: string) => string;

const GENERAL_TITLES: Fill[] = [
  (k) => `${k} Ideas to Save for Later`,
  (k) => `[Number] ${k} Ideas to Try This [Season]`,
  (k) => `${k} for Beginners: Where to Start`,
  (k) => `How to [Goal] with ${k}`,
  (k) => `${k}: Tips, Examples and Inspiration`,
  (k) => `The Easy Guide to ${k}`,
];

const CATEGORY_TITLES: Record<TemplateCategory, Fill[]> = {
  General: [],
  'Fashion & Style': [
    (k) => `${k} Outfit Ideas for [Season]`,
    (k) => `How to Style ${k}: [Number] Looks`,
    (k) => `${k} Looks for [Occasion]`,
    (k) => `What to Wear with ${k}`,
  ],
  'Home & DIY': [
    (k) => `DIY ${k}: Step by Step`,
    (k) => `${k} Ideas for Small Spaces`,
    (k) => `${k} on a Budget: [Number] Ideas`,
    (k) => `Before and After: ${k} Makeover`,
  ],
  'Food & Recipes': [
    (k) => `Easy ${k} Recipe ([Time] Minutes)`,
    (k) => `${k}: Ingredients, Steps and Tips`,
    (k) => `[Number] ${k} Recipes for [Occasion]`,
    (k) => `Healthy ${k} Ideas for [Meal]`,
  ],
  'Business & Marketing': [
    (k) => `${k}: A Beginner's Guide`,
    (k) => `[Number] ${k} Tips for Small Businesses`,
    (k) => `${k} Checklist for [Goal]`,
    (k) => `${k} Mistakes to Avoid`,
  ],
  'Travel & Lifestyle': [
    (k) => `${k} Travel Guide: What to See and Do`,
    (k) => `${k} Itinerary: [Number] Days`,
    (k) => `${k} Packing List for [Season]`,
    (k) => `${k} on a Budget: Tips and Ideas`,
  ],
  'Tech & Digital': [
    (k) => `${k} Setup Guide`,
    (k) => `Best ${k} Tools for [Task]`,
    (k) => `${k} Tips and Shortcuts`,
    (k) => `How to Get Started with ${k}`,
  ],
};

const DESCRIPTIONS: Fill[] = [
  (k) => `${k} ideas and tips for [who it is for]. [One sentence on what this pin shows.] Save it for later.`,
  (k) => `Looking for ${k} inspiration? [What the pin shows], plus [one practical tip]. Tap through for [what the link offers].`,
  (k) => `[What the pin shows]: ${k} made simple. [Add a step, size, time or price if it helps.] Save this pin to your [board name] board.`,
];

const CATEGORY_HASHTAGS: Record<TemplateCategory, string[]> = {
  General: [],
  'Fashion & Style': ['#fashion', '#outfitideas', '#style'],
  'Home & DIY': ['#homedecor', '#diy', '#homeideas'],
  'Food & Recipes': ['#recipes', '#food', '#easyrecipes'],
  'Business & Marketing': ['#marketing', '#smallbusiness', '#businesstips'],
  'Travel & Lifestyle': ['#travel', '#travelideas', '#lifestyle'],
  'Tech & Digital': ['#tech', '#productivity', '#digital'],
};

function titleCase(text: string): string {
  return text.replace(/(^|[\s-])(\p{Ll})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase());
}

function tag(words: string[]): string {
  return `#${words.join('').toLowerCase()}`;
}

/**
 * Titles, descriptions and hashtags for a keyword. `set` picks which titles
 * to show when the category has more than TITLES_PER_SET (it wraps around).
 */
export function pinTemplates(keyword: string, category: string, set = 0): PinTemplates {
  const clean = keyword.replace(/\s+/g, ' ').trim();
  if (!clean) return { titles: [], descriptions: [], hashtags: [] };
  const cat = (TEMPLATE_CATEGORIES as readonly string[]).includes(category) ? (category as TemplateCategory) : 'General';
  const display = titleCase(clean);

  const pool = [...CATEGORY_TITLES[cat], ...GENERAL_TITLES];
  const start = (Math.max(0, Math.trunc(set)) * TITLES_PER_SET) % pool.length;
  const titles = Array.from({ length: Math.min(TITLES_PER_SET, pool.length) }, (_, i) => pool[(start + i) % pool.length](display));

  const descriptions = DESCRIPTIONS.map((fill, i) => {
    const text = fill(clean);
    return i === 0 ? text.charAt(0).toUpperCase() + text.slice(1) : text;
  });

  const words = (clean.match(/[\p{L}\p{N}]+/gu) ?? []).map((w) => w.toLowerCase());
  const hashtags = [
    ...(words.length ? [tag(words)] : []),
    ...(words.length > 1 ? words.filter((w) => w.length >= 3).map((w) => tag([w])) : []),
    ...CATEGORY_HASHTAGS[cat],
  ];
  return { titles, descriptions, hashtags: [...new Set(hashtags)].slice(0, MAX_HASHTAGS) };
}

/** Number of distinct title sets for a category (for the "Show other templates" button). */
export function titleSetCount(category: string): number {
  const cat = (TEMPLATE_CATEGORIES as readonly string[]).includes(category) ? (category as TemplateCategory) : 'General';
  return Math.ceil((CATEGORY_TITLES[cat].length + GENERAL_TITLES.length) / TITLES_PER_SET);
}
