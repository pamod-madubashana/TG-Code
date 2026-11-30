import type { DaemonConnection } from "../daemon/client.js";

export interface TGConfig {
  token: string;
  allowFrom: number[];
  directory: string;
  stream: boolean;
  groupId?: number;
  topicName: string;
  projectName: string;
}

export interface PendingPermission {
  resolve: (status: "allow" | "deny") => void;
  chatId: number;
  messageId: number;
}

export interface PendingQuestion {
  requestID: string;
  sessionID: string;
  chatId: number;
  questions: any[];
  answers: string[][];
  current: number;
  messageId?: number;
  customReplyMessageId?: number;
  awaitingCustom?: boolean;
}

export interface DraftState {
  chatId: number;
  sessionId: string;
  messageId?: number;
  text: string;
  lastEdit: number;
}

export class BridgeState {
  config: TGConfig;
  conn: DaemonConnection;
  daemonBin?: string;
  clientId: string;
  projectId: string;
  activeSessionId: string | null = null;
  threadId: number | null = null;
  pending = new Map<string, PendingPermission>();
  pendingQuestions = new Map<string, PendingQuestion>();
  running = true;
  commands = new Map<string, string>();
  drafts = new Map<string, DraftState>();
  projectDirectory: string;

  constructor(
    config: TGConfig,
    conn: DaemonConnection,
    clientId: string,
    projectId: string,
    daemonBin?: string,
  ) {
    this.config = config;
    this.conn = conn;
    this.daemonBin = daemonBin;
    this.clientId = clientId;
    this.projectId = projectId;
    this.projectDirectory = config.directory;
  }
}
