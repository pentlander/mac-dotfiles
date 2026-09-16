import type { DatabaseSync } from "node:sqlite";

export interface StoredWorkflowEvent {
  version: 1;
  id: string;
  timestamp: string;
  workspaceId: string;
  sourceSurfaceId?: string;
  type: string;
  data: Record<string, unknown>;
}

export interface SequencedWorkflowEvent {
  sequence: number;
  event: StoredWorkflowEvent;
}

export function workflowStateRoot(): string;
export function workflowDatabasePath(): string;
export function openWorkflowDatabase(): DatabaseSync;
export function appendWorkflowEvent(db: DatabaseSync, event: StoredWorkflowEvent): boolean;
export function latestWorkflowEventSequence(db: DatabaseSync, workspaceId: string): number;
export function workflowEventsAfter(db: DatabaseSync, workspaceId: string, sequence: number, limit?: number): SequencedWorkflowEvent[];

export interface ExternalRunTransitionInput {
  provider: string;
  runId: string;
  status: string;
  url?: string;
  goalId?: string;
  workspaceId?: string;
  sessionId?: string;
  sourceSurfaceId?: string;
}

export interface ExternalRunRouteResult {
  routed: boolean;
  changed: boolean;
  reason?: "goal-not-found";
  goalId?: string;
  goalName?: string;
  workspaceId?: string;
  event?: StoredWorkflowEvent;
}

export function routeExternalRunTransition(db: DatabaseSync, input: ExternalRunTransitionInput): ExternalRunRouteResult;
