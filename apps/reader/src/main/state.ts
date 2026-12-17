import { defaultReaderSettings, emptySyncState, type ReaderSettings, type SyncState, type WorkMeta, type SeriesMeta } from '@ao3track/core';

export interface Prefs {
  theme: 'system' | 'light' | 'dark';
  fontSize: number;              // percent
  fontScope: 'page' | 'story';   // enlarge the whole AO3 page (zoom) or only the story text
  trackerUrl: string;            // optional tracker service, e.g. http://localhost:8081
  trackerKey: string;            // tracker API_KEY, needed when the tracker is exposed publicly
  refreshHours: number;          // background reading-list refresh (direct mode); 0 = off
  homeUrl: string;
  lastUrl: string | null;
  favourites: string[];
  readingListSort: 'unread' | 'updated' | 'added' | 'title';
  readingListFilter: 'all' | 'unread' | 'complete' | 'favourites' | 'lost';
  readingListGroup: 'fandom' | 'none';
  collapsedGroups: string[];     // reading-list groups the user folded away
  fandomNames: Record<string, string>; // AO3 fandom tag -> name the user chose for its group
  bounds: { x?: number; y?: number; width: number; height: number; maximized?: boolean };
  paneOpen: boolean;
  shareAo3Login: boolean;        // let the tracker use the AO3 login cookies (fewer rate limits)
  skipUpdateVersion: string | null; // "Skip this version" in the update prompt
}

export interface AppState {
  version: 2;
  sync: SyncState;
  settings: ReaderSettings;
  prefs: Prefs;
}

export const defaultState = (): AppState => ({
  version: 2,
  sync: emptySyncState(),
  settings: defaultReaderSettings(),
  prefs: {
    theme: 'system', fontSize: 100, fontScope: 'page', trackerUrl: '', trackerKey: '', refreshHours: 6,
    homeUrl: 'https://archiveofourown.org/', lastUrl: null, favourites: [],
    readingListSort: 'unread', readingListFilter: 'all', readingListGroup: 'fandom', collapsedGroups: [], fandomNames: {},
    bounds: { width: 1280, height: 860 }, paneOpen: true, shareAo3Login: true, skipUpdateVersion: null,
  },
});

export interface MetaCacheFile {
  works: Record<string, WorkMeta>;
  missing: Record<string, number>;
  /** Works AO3 answered 404 for (deleted), with when we saw it. */
  lost?: Record<string, number>;
  series: Record<string, SeriesMeta>;
}
export const defaultMeta = (): MetaCacheFile => ({ works: {}, missing: {}, lost: {}, series: {} });
