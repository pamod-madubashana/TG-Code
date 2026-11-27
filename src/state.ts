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
}

export interface DraftState {
  chatId: number;
  draftId: number;
  text: string;
  lastSent: number;
  timer: any;
}

export class BridgeState {
  config: TGConfig;
  activeSessionId: string | null = null;
  threadId: number | null = null;
  pending = new Map<string, PendingPermission>();
  pendingQuestions = new Map<string, PendingQuestion>();
  botOffset = 0;
  running = true;
  commands = new Map<string, string>(); // telegram name -> opencode command name
  drafts = new Map<string, DraftState>(); // messageId -> draft
  draftCounter = 1;
  projectDirectory: string;
  constructor(config: TGConfig) {
    this.config = config;
    this.projectDirectory = config.directory;
  }
}
