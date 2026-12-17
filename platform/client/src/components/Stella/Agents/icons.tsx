import {
  BadgeCheck,
  Banknote,
  BarChart3,
  Briefcase,
  Building2,
  Calculator,
  CalendarHeart,
  Car,
  Code,
  Copyright,
  Database,
  DraftingCompass,
  Factory,
  FileSignature,
  Fish,
  Globe,
  Globe2,
  GraduationCap,
  Handshake,
  HardHat,
  HeartHandshake,
  Hotel,
  Kanban,
  Landmark,
  Languages,
  Megaphone,
  MessageCircle,
  Monitor,
  Newspaper,
  Package,
  Palette,
  PiggyBank,
  Pill,
  Plane,
  Scale,
  Scissors,
  SearchCheck,
  ShieldAlert,
  ShieldCheck,
  Ship,
  ShoppingCart,
  Smartphone,
  Sparkles,
  Sprout,
  Stethoscope,
  Store,
  Sun,
  Target,
  Truck,
  Umbrella,
  UserPlus,
  Users,
  Video,
  Wallet,
  Workflow,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

/** Icône de chaque agent métier (nom du catalogue → composant). */
const ICONS: Record<string, LucideIcon> = {
  'badge-check': BadgeCheck,
  banknote: Banknote,
  'bar-chart': BarChart3,
  briefcase: Briefcase,
  building: Building2,
  calculator: Calculator,
  'calendar-heart': CalendarHeart,
  car: Car,
  code: Code,
  copyright: Copyright,
  database: Database,
  'drafting-compass': DraftingCompass,
  factory: Factory,
  'file-signature': FileSignature,
  fish: Fish,
  globe: Globe,
  'globe-2': Globe2,
  'graduation-cap': GraduationCap,
  handshake: Handshake,
  'hard-hat': HardHat,
  'heart-handshake': HeartHandshake,
  hotel: Hotel,
  kanban: Kanban,
  landmark: Landmark,
  languages: Languages,
  megaphone: Megaphone,
  'message-circle': MessageCircle,
  monitor: Monitor,
  newspaper: Newspaper,
  package: Package,
  palette: Palette,
  'piggy-bank': PiggyBank,
  pill: Pill,
  plane: Plane,
  scale: Scale,
  scissors: Scissors,
  'search-check': SearchCheck,
  'shield-alert': ShieldAlert,
  'shield-check': ShieldCheck,
  ship: Ship,
  'shopping-cart': ShoppingCart,
  smartphone: Smartphone,
  sprout: Sprout,
  stethoscope: Stethoscope,
  store: Store,
  sun: Sun,
  target: Target,
  truck: Truck,
  umbrella: Umbrella,
  'user-plus': UserPlus,
  users: Users,
  video: Video,
  wallet: Wallet,
  workflow: Workflow,
};

export function AgentIcon({ name, className }: { name: string; className?: string }) {
  const Icon = ICONS[name] ?? Sparkles;
  return <Icon className={className} aria-hidden="true" />;
}

export type AgentMetier = {
  slug: string;
  agentId: string;
  nom: string;
  groupe: string;
  secteur: string | null;
  icone: string;
  niveau: 'rapide' | 'standard' | 'expert';
  description: string;
  exemples: string[];
  espace: string[];
  logiciels: { nom: string; ouvrir: string }[];
  sites: { nom: string; url: string }[];
};

export type Catalogue = { groupes: { id: string; nom: string }[]; agents: AgentMetier[] };

export const NIVEAUX: Record<AgentMetier['niveau'], string> = { rapide: 'Rapide', standard: 'Senior', expert: 'Expert' };

/** Ouvre une conversation avec l'agent ; `submit` envoie aussitôt la demande. */
export function conversationUrl(agentId: string, prompt?: string, submit = false) {
  const params = new URLSearchParams({ endpoint: 'agents', agent_id: agentId });
  if (prompt) params.set('prompt', prompt);
  if (prompt && submit) params.set('submit', 'true');
  return `/c/new?${params.toString()}`;
}
