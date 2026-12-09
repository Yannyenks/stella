import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { request } from 'librechat-data-provider';

export type ControlMode = 'idle' | 'active' | 'paused' | 'stopped';
export type ControlAccess = 'fichiers' | 'terminal' | 'navigateur' | 'bureau';
export type ControlCommand = 'pause' | 'resume' | 'takeover' | 'handback';

export interface ControlAction {
  id: number;
  at: string;
  server: string;
  tool: string;
  label: string;
  status: 'en_cours' | 'reussie' | 'echouee' | 'refusee';
  detail?: string;
}

export interface MissionStep {
  id: number;
  position: number;
  title: string;
  agent: string | null;
  status: 'planifiee' | 'en_cours' | 'bloquee' | 'reussie' | 'echouee' | 'annulee';
  attempts: number;
  summary: string | null;
}

export interface ControlState {
  mode: ControlMode;
  since: string;
  conversationId?: string;
  current?: ControlAction;
  log: ControlAction[];
  access: Record<ControlAccess, boolean>;
  mission: null | {
    id: number;
    objective: string;
    status: MissionStep['status'];
    steps: MissionStep[];
  };
}

export interface ScreenFrame {
  /** « agent » : la fenêtre sur laquelle votre agent travaille ; « none » : aucune fenêtre ouverte. */
  source?: 'agent' | 'none';
  image: string;
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  cursor: { x: number; y: number };
  agent?: string;
  title?: string;
  app?: string;
  invisible?: boolean;
  intent?: string;
}

const CONTROL_KEY = ['stella', 'control'];

export function useControlState(options: { fast?: boolean } = {}) {
  return useQuery<ControlState>({
    queryKey: CONTROL_KEY,
    queryFn: () => request.get<ControlState>('/api/stella/control'),
    refetchInterval: (data) =>
      data?.mode === 'active' || data?.mode === 'paused' || options.fast ? 1000 : 3000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function useControlCommand() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (command: ControlCommand) => request.post(`/api/stella/control/${command}`),
    onSuccess: (state: Omit<ControlState, 'mission'>) => {
      queryClient.setQueryData<ControlState | undefined>(CONTROL_KEY, (old) =>
        old ? { ...old, ...state } : undefined,
      );
      queryClient.invalidateQueries(CONTROL_KEY);
    },
  });
}

export function useControlAccess() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (access: Partial<Record<ControlAccess, boolean>>) =>
      request.put('/api/stella/control/access', access),
    onSuccess: () => queryClient.invalidateQueries(CONTROL_KEY),
  });
}

export function useScreenFrame(enabled: boolean) {
  return useQuery<ScreenFrame>({
    queryKey: ['stella', 'screen'],
    queryFn: () => request.get<ScreenFrame>('/api/stella/control/screen?width=1280'),
    enabled,
    refetchInterval: enabled ? 1200 : false,
    refetchIntervalInBackground: false,
    keepPreviousData: true,
    retry: false,
  });
}
