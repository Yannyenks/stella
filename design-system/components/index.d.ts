import type * as React from 'react';

export type MissionStatus = 'planifiee' | 'en_cours' | 'bloquee' | 'reussie' | 'echouee' | 'annulee';

export interface CommandBarProps {
  id?: string;
  label?: string;
  placeholder?: string;
  defaultValue?: string;
  /** Agent actif affiché à gauche du pied, en général une AgentChip. */
  agent?: React.ReactNode;
  hint?: string;
  onSubmit?: (text: string) => void;
}
export declare function CommandBar(props: CommandBarProps): React.ReactElement;

export interface MissionStepProps {
  position: number;
  title: string;
  status?: MissionStatus;
  agent?: string;
  attempts?: number;
  /** Description de la preuve vérifiée qui a validé l'étape. */
  proof?: string;
}
export declare function MissionStep(props: MissionStepProps): React.ReactElement;

export interface StatusBadgeProps {
  status?: MissionStatus;
  /** Remplace le libellé par défaut de l'état. */
  children?: React.ReactNode;
}
export declare function StatusBadge(props: StatusBadgeProps): React.ReactElement;

export interface ApprovalPromptProps {
  title: string;
  /** Outil et serveur, par exemple « terminal · start_process ». */
  tool: string;
  args?: string;
  consequence?: string;
  risk?: 'standard' | 'high';
  allowAlways?: boolean;
  onApprove?: () => void;
  onAlways?: () => void;
  onReject?: () => void;
}
export declare function ApprovalPrompt(props: ApprovalPromptProps): React.ReactElement;

export interface AgentChipProps {
  name: string;
  model?: string;
  active?: boolean;
}
export declare function AgentChip(props: AgentChipProps): React.ReactElement;

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'quiet' | 'danger';
  size?: 'sm' | 'md';
}
export declare function Button(props: ButtonProps): React.ReactElement;

export interface MetricProps {
  label: string;
  value: string;
  unit?: string;
  /** Part restante de 0 à 1 ; affiche une jauge, qui passe en alerte sous lowAt. */
  ratio?: number;
  lowAt?: number;
  note?: string;
}
export declare function Metric(props: MetricProps): React.ReactElement;

declare global {
  interface Window {
    Stella: {
      CommandBar: typeof CommandBar;
      MissionStep: typeof MissionStep;
      StatusBadge: typeof StatusBadge;
      ApprovalPrompt: typeof ApprovalPrompt;
      AgentChip: typeof AgentChip;
      Button: typeof Button;
      Metric: typeof Metric;
    };
  }
}
