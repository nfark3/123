// Типы для Telegram WebApp
declare global {
  interface Window {
    Telegram: {
      WebApp: TelegramWebApp;
    };
  }
}

export interface TelegramWebApp {
  initData: string;
  initDataUnsafe: {
    user?: TelegramUser;
    query_id?: string;
  };
  version: string;
  platform: string;
  colorScheme: 'light' | 'dark';
  themeParams: ThemeParams;
  isExpanded: boolean;
  viewportHeight: number;
  viewportStableHeight: number;
  headerColor: string;
  backgroundColor: string;
  ready: () => void;
  expand: () => void;
  close: () => void;
  MainButton: MainButton;
  BackButton: BackButton;
  HapticFeedback: HapticFeedback;
  setHeaderColor: (color: string) => void;
  setBackgroundColor: (color: string) => void;
}

export interface TelegramUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  is_premium?: boolean;
  photo_url?: string;
}

export interface ThemeParams {
  bg_color?: string;
  text_color?: string;
  hint_color?: string;
  link_color?: string;
  button_color?: string;
  button_text_color?: string;
  secondary_bg_color?: string;
}

export interface MainButton {
  text: string;
  color: string;
  textColor: string;
  isVisible: boolean;
  isActive: boolean;
  isProgressVisible: boolean;
  setText: (text: string) => void;
  onClick: (callback: () => void) => void;
  offClick: (callback: () => void) => void;
  show: () => void;
  hide: () => void;
  enable: () => void;
  disable: () => void;
  showProgress: (leaveActive?: boolean) => void;
  hideProgress: () => void;
}

export interface BackButton {
  isVisible: boolean;
  onClick: (callback: () => void) => void;
  offClick: (callback: () => void) => void;
  show: () => void;
  hide: () => void;
}

export interface HapticFeedback {
  impactOccurred: (style: 'light' | 'medium' | 'heavy' | 'rigid' | 'soft') => void;
  notificationOccurred: (type: 'error' | 'success' | 'warning') => void;
  selectionChanged: () => void;
}

// API типы
export interface User {
  id: number;
  telegram_id: number;
  username: string | null;
  first_name: string | null;
  balance: number;
  total_bets: number;
  total_wins: number;
}

export interface Game {
  id: number;
  crash_point: number | null;
  status: 'waiting' | 'flying' | 'crashed';
  created_at: string;
}

export interface Bet {
  id: number;
  amount: number;
  auto_cashout: number | null;
  cashed_out_at: number | null;
  profit: number;
  status: 'active' | 'won' | 'lost';
}

export interface GameHistory {
  id: number;
  crash_point: number;
  created_at: string;
}

export interface Participant {
  name: string;
  amount: number;      // ставка
  cashoutAt: number;   // на каком иксе был автоваут (или желаемый выход)
  cashedOut: boolean;  // фактически вывелся ли игрок
  winAmount: number;   // выигрыш (0 если проиграл)
}

// Расширяем GameHistory для фронтенда (опционально)
export interface GameHistoryExtended extends GameHistory {
  participants?: Participant[];
}
