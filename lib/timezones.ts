// The zones a company may say it works in (migration 161): Canada's, India's
// and a few a company abroad may sit in. Shared by the settings screen and the
// server (lib/server/services/company-time.ts).

export const TIMEZONES: { value: string; label: string; country: 'CA' | 'IN' | 'other' }[] = [
  { value: 'America/St_Johns', label: 'Newfoundland (St. John’s)', country: 'CA' },
  { value: 'America/Halifax', label: 'Atlantic (Halifax, Charlottetown)', country: 'CA' },
  { value: 'America/Moncton', label: 'Atlantic (Moncton)', country: 'CA' },
  { value: 'America/Toronto', label: 'Eastern (Toronto, Ottawa, Montreal)', country: 'CA' },
  { value: 'America/Winnipeg', label: 'Central (Winnipeg)', country: 'CA' },
  { value: 'America/Regina', label: 'Central, no daylight time (Regina, Saskatoon)', country: 'CA' },
  { value: 'America/Edmonton', label: 'Mountain (Edmonton, Calgary)', country: 'CA' },
  { value: 'America/Yellowknife', label: 'Mountain (Yellowknife)', country: 'CA' },
  { value: 'America/Whitehorse', label: 'Yukon (Whitehorse)', country: 'CA' },
  { value: 'America/Iqaluit', label: 'Eastern (Iqaluit)', country: 'CA' },
  { value: 'America/Vancouver', label: 'Pacific (Vancouver, Victoria)', country: 'CA' },
  { value: 'Asia/Kolkata', label: 'India Standard Time', country: 'IN' },
  { value: 'Asia/Dubai', label: 'Gulf (Dubai)', country: 'other' },
  { value: 'Asia/Singapore', label: 'Singapore', country: 'other' },
  { value: 'Europe/London', label: 'United Kingdom', country: 'other' },
  { value: 'America/New_York', label: 'US Eastern', country: 'other' },
  { value: 'America/Los_Angeles', label: 'US Pacific', country: 'other' },
  { value: 'UTC', label: 'UTC', country: 'other' },
];

/** What kind of organisation the company is (migration 161): a business, or one of the not-for-profits. */
export const SECTORS: { value: 'business' | 'npo' | 'school' | 'healthcare' | 'church'; label: string }[] = [
  { value: 'business', label: 'Business' },
  { value: 'npo', label: 'Not-for-profit or charity' },
  { value: 'school', label: 'School or college' },
  { value: 'healthcare', label: 'Healthcare (clinic, hospital, care home)' },
  { value: 'church', label: 'Church or religious organisation' },
];
export type Sector = (typeof SECTORS)[number]['value'];
export const isNonProfit = (sector: string | null | undefined) => !!sector && sector !== 'business';
