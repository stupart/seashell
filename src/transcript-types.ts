export interface TimedTranscriptUnit {
  start: number;
  end: number;
  text: string;
  /** Known source-channel role, when a stereo file was split before ASR. */
  role?: string;
  /** DTW timing point used for speaker assignment when available. */
  anchor?: number;
}

export interface DiarizationTurn {
  start: number;
  end: number;
  speaker: string;
  role?: string;
}

export interface TranscriptSegment {
  /** Stable evidence ID within one transcript record. */
  id?: string;
  start: number;
  end: number;
  /** Stable diarization cluster ID. Human-readable names live in speakers. */
  speaker?: string;
  /** Meet UI timing is a hint, not isolated participant audio or verified identity. */
  speakerSource?: 'google-meet-dom' | 'google-meet-accessibility';
  text: string;
}

export interface Speaker {
  id: string;
  label: string;
  /** Set when Sea Shell proposed the label; renaming the speaker clears it. */
  suggestion?: SpeakerSuggestion;
}

/** A name Sea Shell proposed rather than a person gave: from a known voice, or read off the call's video. */
export type SpeakerSuggestion = VoiceSuggestion | ScreenSuggestion;

/** A name matched from a known voice (src/voiceprints.ts). */
export interface VoiceSuggestion {
  source: 'voice';
  /** The label before the suggestion; renaming back to it undoes the suggestion. */
  previous: string;
  similarity: number;
}

/** A name the meeting's video showed speaking while only this voice talked (src/screen-speakers.ts). */
export interface ScreenSuggestion {
  source: 'screen';
  /** The label before the suggestion; renaming back to it undoes the suggestion. */
  previous: string;
  /** Frames that showed this name speaking, of the frames that showed anyone. */
  frames: number;
  of: number;
}

export interface ActionItem {
  owner: string;
  task: string;
}

export interface TranscriptInsights {
  summary?: string;
  decisions?: string[];
  action_items?: ActionItem[];
}

export interface SpeakerAnalysis {
  status: 'complete' | 'unavailable' | 'failed' | 'source-only' | 'platform-hints';
  model?: string;
  /** User-facing explanation, never raw provider errors or credentials. */
  detail: string;
}

export interface StructuredTranscript extends TranscriptInsights {
  speakerAnalysis?: SpeakerAnalysis;
  transcript: TranscriptSegment[];
  speakers: Speaker[];
}

export interface TranscriptSource {
  path?: string;
  filename: string;
  duration?: number;
  format?: string;
  audioStreamIndex?: number;
  channels?: number;
}

/** Canonical, durable representation used by renderers and the library. */
export interface TranscriptRecord extends StructuredTranscript {
  schemaVersion: 1;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  source: TranscriptSource;
}

export type TranscriptFormat = 'text' | 'json' | 'srt' | 'vtt';
