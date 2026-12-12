import {
  Bot,
  BrainCircuit,
  LayoutDashboard,
  Library,
  Settings,
  CalendarClock,
  Workflow,
  Wrench,
  type LucideIcon,
} from 'lucide-react';

export type SectionId =
  | 'overview'
  | 'agents'
  | 'workflows'
  | 'triggers'
  | 'knowledge'
  | 'tools'
  | 'memory'
  | 'settings';

/** Honest availability label: built sections say so, the rest say when. */
export type SectionStatus = 'Available' | 'Coming in a later phase';

export interface Section {
  id: SectionId;
  label: string;
  icon: LucideIcon;
  tagline: string;
  description: string;
  status: SectionStatus;
  /** For unbuilt sections: what will live here. No placeholder data. */
  upcoming: string[];
}

export const SECTIONS: Section[] = [
  {
    id: 'overview',
    label: 'Overview',
    icon: LayoutDashboard,
    tagline: 'Platform status at a glance',
    description:
      'The home of your AgentFlow workspace: live API connectivity, real agent counts and provider status.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'agents',
    label: 'Agents',
    icon: Bot,
    tagline: 'Create and manage AI agents',
    description:
      'Agents are the core of AgentFlow: each one pairs an LLM provider and model with instructions, scoped to your organization. Chat with them in real time with streaming replies.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'workflows',
    label: 'Workflows',
    icon: Workflow,
    tagline: 'Automate multi-step agent tasks',
    description:
      'Workflows chain agents, LLMs, tools, knowledge and memory into repeatable automations, orchestrated by LangGraph with conditional branches, human approval and live execution monitoring.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'triggers',
    label: 'Triggers',
    icon: CalendarClock,
    tagline: 'Run workflows automatically',
    description:
      'Schedule workflows with cron expressions and time zones, receive signed webhooks, or react to internal and external events — with a durable job queue, retries and dead-letter handling.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'knowledge',
    label: 'Knowledge (RAG)',
    icon: Library,
    tagline: 'Ground agents in your documents',
    description:
      'Upload PDF, TXT and DOCX documents and let agents answer from them with retrieval-augmented generation and source citations instead of guessing.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'tools',
    label: 'Tools',
    icon: Wrench,
    tagline: 'Connect agents to external systems',
    description:
      'Built-in tools agents can call during a reply: enable or disable them for the organization, attach them to individual agents, and approve sensitive calls before they run.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'memory',
    label: 'Memory',
    icon: BrainCircuit,
    tagline: 'What your agents remember',
    description:
      'Long-term facts each agent remembers about you across conversations — inspect, add, delete, or switch memory off per agent.',
    status: 'Available',
    upcoming: [],
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: Settings,
    tagline: 'Workspace and provider configuration',
    description:
      'Your account, organizations and LLM provider configuration. Provider API keys live on the server only — they are never stored in the browser.',
    status: 'Available',
    upcoming: [],
  },
];

export function getSection(id: SectionId): Section {
  const section = SECTIONS.find((s) => s.id === id);
  if (!section) throw new Error(`Unknown section: ${id}`);
  return section;
}
