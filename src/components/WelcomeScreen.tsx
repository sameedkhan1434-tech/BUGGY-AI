import React from 'react';
import type { HealthStatus } from '../types/chat';

interface WelcomeScreenProps {
  health: HealthStatus | null;
  demoMode: boolean;
  hasConfiguredBackend?: boolean;
  isCheckingHealth?: boolean;
  onRetryHealth?: () => void;
  onToggleDemoMode: () => void;
  onSelectPrompt: (prompt: string) => void;
}

// Clean empty home screen: no middle content (no greeting, demo banner,
// or suggestion cards) — only the top bar and the chat box at the bottom.
export const WelcomeScreen: React.FC<WelcomeScreenProps> = () => (
  <div className="flex-1" aria-hidden="true" />
);
