import { useState, useEffect, useRef, useCallback } from 'react'
import { api } from './api'
import { User, GameHistory, GameHistoryExtended, Participant } from './types'

type GamePhase = 'betting' | 'flying' | 'crashed';
type Tab = 'top' | 'game' | 'profile';

interface DualBet {
  id: number;
  amount: number;
  autoCashout: number;
  hasBet: boolean;
  cashedOut: boolean;
  winAmount: number;
  autoBet: boolean;       // Автоставка
  autoWithdraw: boolean;  // Автовывод
  betId?: number;
  pending?: boolean;
}

interface Confetti {
  id: number;
  x: number;
  color: string;
  delay: number;
  size: number;
}

interface FloatingMoney {
  id: number;
  amount: number;
  x: number;
  y: number;
}

const PRESET_BETS = [400, 2000, 4000, 8000];
const CONFETTI_COLORS = ['#ff0', '#f0f', '#0ff', '#0f0', '#f00', '#00f', '#fff'];

function App() {
  const tg = window.Telegram?.WebApp;
  
  // Navigation
  const [activeTab, setActiveTab] = useState<Tab>('game');
  
  // User state
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  
  // Game phase state
  const [phase, setPhase] = useState<GamePhase>('betting');
  const [countdown, setCountdown] = useState(10);
  const [crashedCountdown, setCrashedCountdown] = useState(10);
  const [multiplier, setMultiplier] = useState(1.00);
  const [displayMultiplier, setDisplayMultiplier] = useState(1.00); // Сглаженное значение для отображения
  const [crashPoint, setCrashPoint] = useState(0);
  // Target multiplier (from server) — анимируем displayMultiplier к этому значению
  const targetMultiplierRef = useRef<number>(1.00);
  const lastFrameRef = useRef<number | null>(null);
  
  // Dual Bet state
  const [dualBets, setDualBets] = useState<[DualBet, DualBet]>([
    { id: 1, amount: 100, autoCashout: 2.0, hasBet: false, cashedOut: false, winAmount: 0, autoBet: false, autoWithdraw: false },
    { id: 2, amount: 100, autoCashout: 2.0, hasBet: false, cashedOut: false, winAmount: 0, autoBet: false, autoWithdraw: false },
  ]);
  const [activeBetSlot, setActiveBetSlot] = useState<1 | 2>(1);
  
  // Auto-bet state
  // (removed global autoplay toggle)
  
  // Visual effects state
  const [confetti, setConfetti] = useState<Confetti[]>([]);
  const [floatingMoney, setFloatingMoney] = useState<FloatingMoney[]>([]);
  const [showBigWin, setShowBigWin] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  
  // History & UI
  const [history, setHistory] = useState<GameHistoryExtended[]>([]);
  const [serverHash, setServerHash] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  
  // Refs for animation
  const animationRef = useRef<number | null>(null);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startTimeRef = useRef<number>(0);
  const crashPointRef = useRef<number>(0);
  const userBalanceRef = useRef<number>(0);
  const dualBetsRef = useRef(dualBets);
  const autoBetProcessedRef = useRef<number>(0); // ID раунда для которого уже обработана автоставка
  const nextCrashRef = useRef<number | null>(null);
  const [nextCrashPoint, setNextCrashPoint] = useState<number | null>(null);  // Server's crash point for admin
  const [onlineCount, setOnlineCount] = useState<number>(0);
  const [currentParticipants, setCurrentParticipants] = useState<Participant[]>([]);
  const currentParticipantsRef = useRef<Participant[]>([]);
  const lastParticipantsUpdateRef = useRef<number>(0);

  // Онлайн (рандомный 100-150), обновляется каждые 5s
  useEffect(() => {
    const setRandom = () => setOnlineCount(100 + Math.floor(Math.random() * 51));
    setRandom();
    const id = setInterval(() => setRandom(), 5000);
    return () => clearInterval(id);
  }, []);
  
  // Keep refs in sync
  useEffect(() => {
    userBalanceRef.current = user?.balance ?? 0;
  }, [user?.balance]);
  
  useEffect(() => {
    dualBetsRef.current = dualBets;
  }, [dualBets]);
  
  useEffect(() => {
    currentParticipantsRef.current = currentParticipants;
  }, [currentParticipants]);
  
  // Get current active bet
  const currentBet = dualBets[activeBetSlot - 1];
  
  // Check if any bet is placed
  const hasBetAny = dualBets.some(b => b.hasBet);

  // Helper to update balance atomically (kept for backwards compat, but prefer refreshBalance)
  const changeBalance = useCallback((delta: number) => {
    setUser(prev => prev ? { ...prev, balance: Math.max(0, Math.floor(prev.balance + delta)) } : prev);
  }, []);

  // Server-authoritative: fetch fresh balance from backend
  const refreshBalance = useCallback(async () => {
    if (!user) return;
    try {
      const fresh = await api.getUser(user.telegram_id);
      if (fresh && typeof fresh.balance === 'number') {
        setUser(prev => prev ? { ...prev, balance: fresh.balance } : prev);
      }
    } catch (e) {
      console.error('refreshBalance error', e);
    }
  }, [user]);

  // Генерация хеша
  const generateServerHash = useCallback(() => {
    const hash = Array.from({ length: 64 }, () => 
      Math.floor(Math.random() * 16).toString(16)
    ).join('');
    setServerHash(hash);
  }, []);

  // Генерация точки краша (house edge ~3%)
  const generateCrashPoint = useCallback(() => {
    const e = 0.97; // 97% RTP
    const h = Math.random();
    if (h > e) return 1.00; // Мгновенный краш
    return Math.max(1.00, Math.floor(100 / (1 - h / e)) / 100);
  }, []);

  // Генерация рандомных участников для истории
  const NAMES = [
    'Alex', 'Maria', 'Ivan', 'Olga', 'Pavel', 'Sasha', 'Dmitry', 'Nadia', 'Kirill', 'Anna',
    'Maks', 'Elena', 'Viktor', 'Ira', 'Oleg', 'Yulia'
  ];

  const generateParticipants = useCallback((crash: number) => {
    const count = Math.floor(Math.random() * 6) + 4; // 4-9 участников
    const parts = [] as import('./types').Participant[];
    for (let i = 0; i < count; i++) {
      const name = NAMES[Math.floor(Math.random() * NAMES.length)];
      // Большинство ставок мелкие (100-1000), небольшой процент — крупные
      const isBigBet = Math.random() < 0.12; // ~12% большие ставки
      const amount = isBigBet
        ? [2000, 5000, 10000, 20000][Math.floor(Math.random() * 4)]
        : Math.floor(Math.random() * 901) + 100; // 100..1000
      // Большая часть закрывается до x2: распределение для не-high
      const isHighRoller = Math.random() < 0.12; // ~12% high-roll
      let cashoutAt: number;
      if (isHighRoller) {
        // High rollers — до 10x
        cashoutAt = +(Math.random() * 9 + 1).toFixed(2); // 1.00 - 10.00
      } else {
        // Для остальных — скошенное распределение:
        // 60% между 1.05-1.5, 30% между 1.5-2.0, 10% между 2.0-3.0
        const r = Math.random();
        if (r < 0.60) cashoutAt = +(Math.random() * (1.5 - 1.05) + 1.05).toFixed(2);
        else if (r < 0.90) cashoutAt = +(Math.random() * (2.0 - 1.5) + 1.5).toFixed(2);
        else cashoutAt = +(Math.random() * (3.0 - 2.0) + 2.0).toFixed(2);
      }
      const cashedOut = cashoutAt <= crash;
      const winAmount = cashedOut ? Math.floor(amount * cashoutAt) : 0;
      parts.push({ name, amount, cashoutAt, cashedOut, winAmount });
    }
    return parts;
  }, []);

  // === ФАЗА КРАША ===
  const startCrashedPhase = useCallback((finalCrash: number) => {
    if (animationRef.current) cancelAnimationFrame(animationRef.current);
    
    setPhase('crashed');
    setCrashPoint(finalCrash);
    
    if (tg?.HapticFeedback) {
      tg.HapticFeedback.notificationOccurred('error');
    }
    
    // Генерируем участников раунда и добавляем в историю, включая текущих игроков
    const parts = generateParticipants(finalCrash);
    // Use ref to get current participants (avoids stale closure)
    const currentParts = currentParticipantsRef.current;
    // Merge currentParticipants (user and manual bets) with generated ones, preferring currentParticipants
    const merged: Participant[] = [];
    const seen = new Set<string>();
    // add current participants first
    currentParts.forEach(p => {
      merged.push(p);
      seen.add(p.name);
    });
    // then add generated participants if name not present
    parts.forEach(p => {
      if (!seen.has(p.name)) merged.push(p);
    });

    setHistory(prev => [{
      id: Date.now(),
      crash_point: finalCrash,
      created_at: new Date().toISOString(),
      participants: merged,
    }, ...prev.slice(0, 9)]);
    // reset current participants after round
    setCurrentParticipants([]);
  }, [tg]);

  // === ФАЗА ПОЛЁТА ===
  const startFlyingPhase = useCallback(() => {
    if (countdownRef.current) clearInterval(countdownRef.current);
    
    const crash = nextCrashRef.current ?? generateCrashPoint();
    crashPointRef.current = crash;
    nextCrashRef.current = null;
    setCrashPoint(crash);
    setPhase('flying');
    setMultiplier(1.00);
    setDisplayMultiplier(1.00);
    startTimeRef.current = Date.now();
    
    if (tg?.HapticFeedback) {
      tg.HapticFeedback.impactOccurred('heavy');
    }
    
    let lastDisplayMultiplier = 1.0;
    
    // Анимация множителя
    const animate = () => {
      const elapsed = (Date.now() - startTimeRef.current) / 1000;
      // Экспоненциальный рост: быстрее для заметного движения персонажа
      const newMultiplier = Math.pow(Math.E, elapsed * 0.12); // Быстрее (было 0.06)
      
      if (newMultiplier >= crashPointRef.current) {
        // КРАШ!
        setMultiplier(crashPointRef.current);
        setDisplayMultiplier(crashPointRef.current);
        startCrashedPhase(crashPointRef.current);
        return;
      }
      
      setMultiplier(newMultiplier);
      
      // Плавная интерполяция для визуала (lerp) - быстрее для движения
      lastDisplayMultiplier = lastDisplayMultiplier + (newMultiplier - lastDisplayMultiplier) * 0.5;
      setDisplayMultiplier(lastDisplayMultiplier);
      
      animationRef.current = requestAnimationFrame(animate);
    };
    
    animationRef.current = requestAnimationFrame(animate);
  }, [generateCrashPoint, startCrashedPhase, tg]);

  // === ЛОКАЛЬНЫЕ ФАЗЫ ОТКЛЮЧЕНЫ - СЕРВЕР УПРАВЛЯЕТ РАУНДАМИ ===
  // Функции startBettingPhase, startFlyingPhase оставлены как заглушки для совместимости
  // Реальное управление фазами происходит через WebSocket события от сервера
  
  const startBettingPhase = useCallback(() => {
    // ОТКЛЮЧЕНО - сервер управляет через round_waiting
    console.log('[local] startBettingPhase called but disabled - server controls phases');
  }, []);

  // Эффект для нового раунда после краша - используем серверный countdown
  // Локальный crashedCountdown синхронизируется с сервером через polling
  useEffect(() => {
    if (phase === 'crashed') {
      // Не используем локальный таймер - countdown приходит от сервера
    }
  }, [phase]);

  // Инициализация
  useEffect(() => {
    if (tg) {
      tg.ready();
      tg.expand();
    }
    
    const initApp = async () => {
      try {
        // Получаем данные пользователя из Telegram
        const tgUser = tg?.initDataUnsafe?.user;
        
        const userData = await api.auth(
          tgUser?.id || Math.floor(Math.random() * 1000000),
          tgUser?.username || 'guest',
          tgUser?.first_name || 'Player'
        );
        
        setUser(userData);
        generateServerHash();
        setIsLoading(false);
        
        // Сервер управляет раундами через WebSocket - ждём round_waiting события
        // startBettingPhase() - ОТКЛЮЧЕНО, полагаемся на сервер
        
      } catch (err) {
        console.error('Init error:', err);
        setError('Ошибка загрузки');
        setIsLoading(false);
      }
    };

    initApp();
    
    return () => {
      if (animationRef.current) cancelAnimationFrame(animationRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Автоскролл вниз: при заходе на вкладку игры или смене фазы/истории
  useEffect(() => {
    const scrollToBottom = () => {
      try {
        window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
      } catch (e) {
        // ignore
      }
    };

    // Скроллим сразу и несколько раз с задержкой (чтобы учесть рендер компонентов)
    scrollToBottom();
    const t1 = setTimeout(scrollToBottom, 300);
    const t2 = setTimeout(scrollToBottom, 600);
    const t3 = setTimeout(scrollToBottom, 1000);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
    };
  }, [activeTab, phase, history.length, currentParticipants.length]);

  // Скроллим при первой загрузке
  useEffect(() => {
    const scrollToBottom = () => {
      window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
    };
    // Несколько попыток скролла при загрузке
    scrollToBottom();
    const intervals = [100, 300, 500, 1000, 2000].map(ms => 
      setTimeout(scrollToBottom, ms)
    );
    return () => intervals.forEach(clearTimeout);
  }, []);

  // Polling refs
  const lastGameIdRef = useRef<number | null>(null);
  const lastStatusRef = useRef<string | null>(null);
  
  // WebSocket для мгновенной синхронизации
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<any>(null);
  
  useEffect(() => {
    // Определяем WebSocket URL
    const isCodespace = window.location.hostname.includes('.app.github.dev');
    const isProd = !isCodespace && window.location.port !== '9001' && window.location.port !== '5173';
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsHost = isProd ? `${window.location.hostname}:8002` : window.location.host;
    const wsUrl = `${wsProtocol}//${wsHost}/ws/rounds`;
    
    let isActive = true;
    
    const connect = () => {
      if (!isActive) return;
      
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;
      
      ws.onopen = () => {
        console.log('[WS] Connected');
        // Ping каждые 30 секунд
        const pingInterval = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 30000);
        ws.addEventListener('close', () => clearInterval(pingInterval));
      };
      
      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          
          if (data.type === 'round_waiting') {
            setPhase('betting');
            setCountdown(data.countdown || 10);
            setMultiplier(1.0);
            setDisplayMultiplier(1.0);
            // Сброс ставок при новом раунде
            if (data.game_id !== lastGameIdRef.current) {
              lastGameIdRef.current = data.game_id;
              setDualBets(prev => {
                const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
                updated[0] = { ...updated[0], hasBet: false, cashedOut: false, winAmount: 0, betId: undefined, pending: false };
                updated[1] = { ...updated[1], hasBet: false, cashedOut: false, winAmount: 0, betId: undefined, pending: false };
                return updated;
              });
              refreshBalance();
            }
          }
          
          if (data.type === 'countdown') {
            setCountdown(data.countdown);
          }
          
          if (data.type === 'round_start') {
            setPhase('flying');
            setMultiplier(1.0);
            setDisplayMultiplier(1.0);
            lastGameIdRef.current = data.game_id;
          }
          
          if (data.type === 'multiplier') {
            const mult = typeof data.multiplier === 'number' ? data.multiplier : 1.0;
            setMultiplier(mult);
            setDisplayMultiplier(mult);
          }
          
          if (data.type === 'crash') {
            setPhase('crashed');
            const crashMult = typeof data.crash_point === 'number' ? data.crash_point : data.multiplier;
            setMultiplier(crashMult);
            setDisplayMultiplier(crashMult);
            setCrashPoint(crashMult);
            setCountdown(data.countdown || 3);
            // Очищаем проигравшие ставки
            setDualBets(prev => {
              const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
              if (updated[0].hasBet && !updated[0].cashedOut) {
                updated[0] = { ...updated[0], hasBet: false, betId: undefined, cashedOut: false };
              }
              if (updated[1].hasBet && !updated[1].cashedOut) {
                updated[1] = { ...updated[1], hasBet: false, betId: undefined, cashedOut: false };
              }
              return updated;
            });
            // Добавляем в историю
            const newEntry = { 
              id: data.game_id || Date.now(), 
              crash_point: crashMult, 
              created_at: new Date().toISOString(), 
              participants: data.participants || [] 
            };
            setHistory(prev => {
              if (prev.some(h => h.id === newEntry.id)) return prev;
              return [newEntry, ...prev.slice(0, 9)];
            });
            refreshBalance();
          }
          
          if (data.type === 'bet_cashed') {
            // Автокешаут от сервера
            const betInfo = data.bet;
            if (betInfo && betInfo.user_id === user?.id) {
              setDualBets(prev => {
                const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
                for (let i = 0; i < 2; i++) {
                  if (updated[i].betId === betInfo.bet_id) {
                    updated[i] = {
                      ...updated[i],
                      cashedOut: true,
                      winAmount: betInfo.profit,
                    };
                  }
                }
                return updated;
              });
              refreshBalance();
            }
          }
          
        } catch (e) {
          // ignore parse errors
        }
      };
      
      ws.onclose = () => {
        console.log('[WS] Disconnected, reconnecting...');
        wsRef.current = null;
        if (isActive) {
          reconnectTimeoutRef.current = setTimeout(connect, 1000);
        }
      };
      
      ws.onerror = (err) => {
        console.error('[WS] Error:', err);
        ws.close();
      };
    };
    
    connect();
    
    return () => {
      isActive = false;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close();
      }
    };
  }, [user?.id, refreshBalance]);

  // Ref для отслеживания обработанных автокешаутов в текущем раунде
  const autoCashedOutRef = useRef<Set<number>>(new Set());
  
  // Сброс ref при начале нового раунда
  useEffect(() => {
    if (phase === 'betting') {
      autoCashedOutRef.current = new Set();
    }
  }, [phase]);
  
  // HTTP Polling как backup — всегда работает, независимо от WebSocket
  useEffect(() => {
    const isProd = window.location.port !== '9001' && window.location.port !== '5173';
    const apiBase = isProd ? `${window.location.protocol}//${window.location.hostname}:8002` : '';
    
    let isActive = true;
    
    const poll = async () => {
      if (!isActive) return;
      try {
        const res = await fetch(`${apiBase}/api/rounds/state`);
        if (!res.ok) return;
        const data = await res.json();
        
        const status = data.status;
        const gameId = data.game_id;
        const isNewRound = gameId !== lastGameIdRef.current;
        
        // Обновляем состояние из polling
        if (status === 'waiting') {
          if (phase !== 'betting' || isNewRound) {
            setPhase('betting');
            lastGameIdRef.current = gameId;
            if (isNewRound) {
              setDualBets(prev => {
                const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
                updated[0] = { ...updated[0], hasBet: false, cashedOut: false, winAmount: 0, betId: undefined, pending: false };
                updated[1] = { ...updated[1], hasBet: false, cashedOut: false, winAmount: 0, betId: undefined, pending: false };
                return updated;
              });
              refreshBalance();
            }
          }
          if (typeof data.countdown === 'number') setCountdown(data.countdown);
        } else if (status === 'flying') {
          if (phase !== 'flying') {
            setPhase('flying');
            lastGameIdRef.current = gameId;
          }
          const mult = typeof data.multiplier === 'number' ? data.multiplier : 1.0;
          setMultiplier(mult);
          setDisplayMultiplier(mult);
        } else if (status === 'crashed') {
          if (phase !== 'crashed') {
            setPhase('crashed');
            const crashMult = data.crash_point || data.multiplier;
            setMultiplier(crashMult);
            setDisplayMultiplier(crashMult);
            setCrashPoint(crashMult);
            // Очищаем проигравшие ставки
            setDualBets(prev => {
              const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
              if (updated[0].hasBet && !updated[0].cashedOut) {
                updated[0] = { ...updated[0], hasBet: false, betId: undefined };
              }
              if (updated[1].hasBet && !updated[1].cashedOut) {
                updated[1] = { ...updated[1], hasBet: false, betId: undefined };
              }
              return updated;
            });
            // История
            const newEntry = { id: gameId, crash_point: crashMult, created_at: new Date().toISOString(), participants: [] };
            setHistory(prev => {
              if (prev.some(h => h.id === newEntry.id)) return prev;
              return [newEntry, ...prev.slice(0, 9)];
            });
            refreshBalance();
          }
          if (typeof data.countdown === 'number') setCountdown(data.countdown);
        }
      } catch (e) {
        // ignore
      }
    };
    
    // Poll каждые 100ms
    const interval = setInterval(poll, 100);
    poll();
    
    return () => {
      isActive = false;
      clearInterval(interval);
    };
  }, [phase, refreshBalance]);

  // Автокешаут теперь обрабатывается на сервере (RoundManager.process_auto_cashouts).
  // Клиент слушает 'bet_cashed' события через WebSocket и обновляет UI/баланс оттуда.
  // Оставляем пустой эффект для совместимости и возможного UI-индикатора.
  useEffect(() => {
    // Server handles auto-cashout; UI updates come via 'bet_cashed' WebSocket event
  }, [multiplier, phase, tg, dualBets]);

  // === ОБРАБОТЧИКИ ===
  const handlePlaceBet = (slot: 1 | 2) => {
    if (phase !== 'betting' || !user) return;

    const bet = dualBetsRef.current[slot - 1];
    if (bet.hasBet) return;
    if (bet.amount > userBalanceRef.current) {
      setError('Недостаточно средств');
      setTimeout(() => setError(null), 2000);
      return;
    }

    // Disable local slot until server responds
    setDualBets(prev => {
      const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
      updated[slot - 1] = { ...updated[slot - 1], hasBet: true, pending: true };
      return updated;
    });

    // Call server to place bet (server will deduct balance)
    (async () => {
        try {
        const res = await api.placeBet(user!.telegram_id, bet.amount, bet.autoCashout || undefined);
        if (res && res.id) {
          setDualBets(prev => {
            const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
            updated[slot - 1] = { ...updated[slot - 1], hasBet: true, betId: res.id, pending: false };
            return updated;
          });
          // add to participants UI
          const username = user?.username || 'You';
          setCurrentParticipants(prev => [{ name: username, amount: bet.amount, cashoutAt: bet.autoCashout || 0, cashedOut: false, winAmount: 0 }, ...prev]);
          await refreshBalance();
        } else {
          // Try to show server error message if present
          const errMsg = res && (res.detail || res.error) ? (res.detail || res.error) : 'Ошибка сети при ставке';
          setDualBets(prev => {
            const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
            updated[slot - 1] = { ...updated[slot - 1], hasBet: false, pending: false };
            return updated;
          });
          setError(errMsg);
          setTimeout(() => setError(null), 2000);
        }
      } catch (e) {
        // network / unexpected error
        setDualBets(prev => {
          const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
          updated[slot - 1] = { ...updated[slot - 1], hasBet: false, pending: false };
          return updated;
        });
        const msg = e && ((e as Error).message || String(e)) ? ((e as Error).message || String(e)) : 'Ошибка сети при ставке';
        setError(msg);
        setTimeout(() => setError(null), 2000);
      }
    })();
  };

  const handleCancelBet = async (slot: 1 | 2) => {
    if (phase !== 'betting' || !user) return;
    
    const bet = dualBets[slot - 1];
    if (!bet.hasBet) return;
    
    // TODO: call server cancel endpoint; for now just update UI
    setDualBets(prev => {
      const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
      updated[slot - 1] = { ...updated[slot - 1], hasBet: false, betId: undefined };
      return updated;
    });
    // Удаляем себя из текущих участников (по имени и сумме)
    const username = user?.username || 'You';
    setCurrentParticipants(prev => prev.filter(p => !(p.name === username && p.amount === bet.amount)));
    // Refresh balance from server (server should have refunded on cancel)
    await refreshBalance();
  };

  const handleCashout = (slot: 1 | 2) => {
    console.log('[handleCashout] called, slot=', slot, 'phase=', phase, 'user=', !!user);
    if (phase !== 'flying' || !user) return;

    const bet = dualBets[slot - 1];
    console.log('[handleCashout] bet=', bet);
    if (!bet.hasBet || bet.cashedOut) return;
    if (!bet.betId) {
      setError('Bet id отсутствует, повторите попытку');
      setTimeout(() => setError(null), 2000);
      return;
    }

    console.log('[handleCashout] calling api.cashout with betId=', bet.betId);
    // call server to cashout — do not send local multiplier, let server use authoritative current value
    (async () => {
      try {
        // Сразу вызываем cashout без предварительной проверки — сервер сам вернёт ошибку если ставка закрыта
        const res = await api.cashout(bet.betId!);
        console.log('[handleCashout] response=', res);
        if (res && !res.error && res.status === 'won' && res.bet) {
          const profit = Math.floor(res.profit ?? res.bet.profit ?? 0);
          setDualBets(prev => {
            const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
            updated[slot - 1] = { ...updated[slot - 1], cashedOut: true, winAmount: profit };
            return updated;
          });
          // Server-authoritative: refresh balance after cashout
          await refreshBalance();
          triggerWinEffects(profit, multiplier);
          if (tg?.HapticFeedback) tg.HapticFeedback.notificationOccurred('success');
        } else {
            // Сервер вернул ошибку — ставка уже закрыта или краш
            const msg = res?.detail || 'Кешаут не выполнен';
            setError(msg);
            setTimeout(() => setError(null), 2500);
            // Очищаем локальное состояние ставки
            setDualBets(prev => {
              const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
              updated[slot - 1] = { ...updated[slot - 1], hasBet: false, betId: undefined, cashedOut: false };
              return updated;
            });
            await refreshBalance();
        }
      } catch (e: any) {
          // Сетевая ошибка
          const msg = e?.message || 'Ошибка сети при кешауте';
          setError(msg);
          setTimeout(() => setError(null), 2500);
          // Очищаем локальное состояние ставки при ошибке
          setDualBets(prev => {
            const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
            updated[slot - 1] = { ...updated[slot - 1], hasBet: false, betId: undefined, cashedOut: false };
            return updated;
          });
          await refreshBalance();
      }
    })();
  };
  
  // === VISUAL EFFECTS ===
  const triggerWinEffects = (amount: number, mult: number) => {
    // Show floating money
    const newFloatingMoney: FloatingMoney = {
      id: Date.now(),
      amount,
      x: 50 + (Math.random() - 0.5) * 40,
      y: 30,
    };
    setFloatingMoney(prev => [...prev, newFloatingMoney]);
    setTimeout(() => {
      setFloatingMoney(prev => prev.filter(m => m.id !== newFloatingMoney.id));
    }, 2000);
    
    // Big win for multiplier >= 3x
    if (mult >= 3) {
      setShowBigWin(true);
      setTimeout(() => setShowBigWin(false), 3000);
      
      // Confetti for big wins
      const newConfetti: Confetti[] = Array.from({ length: 50 }, (_, i) => ({
        id: Date.now() + i,
        x: Math.random() * 100,
        color: CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)],
        delay: Math.random() * 0.5,
        size: Math.random() * 8 + 4,
      }));
      setConfetti(newConfetti);
      setTimeout(() => setConfetti([]), 4000);
    }
  };

  // Изменение ставки
  const adjustBet = (slot: 1 | 2, delta: number) => {
    const bet = dualBets[slot - 1];
    if (bet.hasBet) return;
    
    setDualBets(prev => {
      const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
      updated[slot - 1] = { 
        ...updated[slot - 1], 
        amount: Math.max(10, Math.min(10000, bet.amount + delta))
      };
      return updated;
    });
  };
  
  // Установка ставки из предустановки
  const setPresetBet = (slot: 1 | 2, amount: number) => {
    const bet = dualBets[slot - 1];
    if (bet.hasBet) return;
    
    setDualBets(prev => {
      const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
      updated[slot - 1] = { ...updated[slot - 1], amount };
      return updated;
    });
    setActiveBetSlot(slot);
  };

  // Установка автокешаута
  const setAutoCashoutValue = (slot: 1 | 2, value: number) => {
    setDualBets(prev => {
      const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
      updated[slot - 1] = { ...updated[slot - 1], autoCashout: value };
      return updated;
    });
  };

  // Цвет истории
  const getHistoryColor = (cp: number) => {
    if (cp < 1.5) return 'bg-red-500';
    if (cp < 2) return 'bg-orange-500';
    if (cp < 5) return 'bg-green-500';
    return 'bg-purple-500';
  };

  // === ЗАГРУЗКА ===
  if (isLoading) {
    return (
      <div className="min-h-screen bg-[#060211] flex flex-col items-center justify-center relative overflow-hidden">
        {/* Background gradient */}
        <div className="absolute inset-0 bg-gradient-to-b from-[#1a0a2e] via-[#0f0519] to-[#060211]" />
        
        {/* Animated particles */}
        <div className="absolute inset-0 overflow-hidden">
          {[...Array(20)].map((_, i) => (
            <div
              key={i}
              className="absolute rounded-full bg-purple-500/20"
              style={{
                width: `${Math.random() * 4 + 2}px`,
                height: `${Math.random() * 4 + 2}px`,
                left: `${Math.random() * 100}%`,
                top: `${Math.random() * 100}%`,
                animation: `float ${Math.random() * 3 + 2}s ease-in-out infinite`,
                animationDelay: `${Math.random() * 2}s`,
              }}
            />
          ))}
        </div>
        
        {/* Animated glow */}
        <div className="relative z-10 flex flex-col items-center">
          {/* Glowing circle */}
          <div className="relative w-60 h-60 mb-8">
            {/* Outer glow ring */}
            <div 
              className="absolute inset-0 rounded-full border-4 border-[#b172ff]/30"
              style={{ animation: 'ringPulse 2s ease-in-out infinite' }}
            />
            
            {/* Middle glow ring */}
            <div 
              className="absolute inset-4 rounded-full border-2 border-[#8e46ff]/40"
              style={{ animation: 'ringPulse 2s ease-in-out infinite 0.3s' }}
            />
            
            {/* Outer glow */}
            <div className="absolute inset-0 rounded-full bg-[#c86edb] animate-pulse opacity-50 blur-xl" />
            
            {/* Main circle */}
            <div className="absolute inset-8 rounded-full bg-gradient-to-br from-[#b172ff] to-[#8e46ff] flex items-center justify-center shadow-2xl">
              {/* Inner glow */}
              <div className="absolute inset-4 rounded-full bg-gradient-to-t from-transparent to-white/10" />
              {/* Rocket */}
              <div className="text-7xl" style={{ animation: 'rocketFloat 2s ease-in-out infinite' }}>
                🚀
              </div>
            </div>
            
            {/* Orbiting star */}
            <div 
              className="absolute w-6 h-6"
              style={{ animation: 'orbit 3s linear infinite' }}
            >
              <span className="text-xl">⭐</span>
            </div>
            
            {/* Stars */}
            <div className="absolute -top-2 -left-2 text-2xl animate-pulse" style={{ animationDelay: '0s' }}>⭐</div>
            <div className="absolute -top-2 -right-2 text-xl animate-pulse" style={{ animationDelay: '0.5s' }}>✨</div>
            <div className="absolute -bottom-2 right-4 text-lg animate-pulse" style={{ animationDelay: '1s' }}>💫</div>
          </div>
          
          {/* Title */}
          <div className="flex gap-1 mb-6">
            {'РОКЕТКА'.split('').map((letter, i) => (
              <span 
                key={i}
                className="text-3xl font-black text-white drop-shadow-[0_0_10px_rgba(139,92,246,0.5)]"
                style={{ 
                  animation: 'letterBounce 1.5s ease-in-out infinite',
                  animationDelay: `${i * 0.1}s`
                }}
              >
                {letter}
              </span>
            ))}
          </div>
          
          {/* Progress bar */}
          <div className="w-64 h-2 bg-[#161024] rounded-full overflow-hidden relative">
            {/* Shimmer background */}
            <div className="absolute inset-0 skeleton" />
            <div 
              className="h-full bg-gradient-to-r from-[#ff9c00] via-[#ffb300] to-[#ff8500] rounded-full relative"
              style={{ 
                animation: 'loadProgress 2s ease-out forwards',
                width: '0%'
              }}
            >
              {/* Shine effect */}
              <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/30 to-transparent animate-shimmer" />
            </div>
          </div>
          <div className="text-gray-400 text-sm mt-2 font-medium">Загрузка игры...</div>
          
          {/* Skeleton preview */}
          <div className="mt-8 flex gap-2 opacity-50">
            <div className="skeleton w-20 h-8 rounded-lg" />
            <div className="skeleton w-20 h-8 rounded-lg" />
            <div className="skeleton w-20 h-8 rounded-lg" />
          </div>
        </div>
        
        <style>{`
          @keyframes rocketFloat {
            0%, 100% { transform: translateY(0) rotate(-15deg); }
            50% { transform: translateY(-20px) rotate(-15deg); }
          }
          @keyframes letterBounce {
            0%, 100% { transform: translateY(0); }
            50% { transform: translateY(-10px); }
          }
          @keyframes loadProgress {
            0% { width: 0%; }
            100% { width: 100%; }
          }
          @keyframes ringPulse {
            0%, 100% { transform: scale(1); opacity: 0.3; }
            50% { transform: scale(1.1); opacity: 0.6; }
          }
          @keyframes orbit {
            0% { transform: rotate(0deg) translateX(120px) rotate(0deg); }
            100% { transform: rotate(360deg) translateX(120px) rotate(-360deg); }
          }
          @keyframes float {
            0%, 100% { transform: translateY(0); opacity: 0.3; }
            50% { transform: translateY(-20px); opacity: 0.6; }
          }
          @keyframes shimmer {
            0% { transform: translateX(-100%); }
            100% { transform: translateX(100%); }
          }
          .animate-shimmer {
            animation: shimmer 1.5s infinite;
          }
        `}</style>
      </div>
    );
  }

  // === RENDER - LUCKY JET STYLE ===
  return (
    <div className="min-h-screen bg-[#060211] text-white flex flex-col overflow-hidden pb-16 px-2">
      {/* Header - Lucky Jet purple theme */}
      <header className="px-2 py-2 flex justify-between items-center bg-[#0d0520]/90 backdrop-blur-sm border-b border-[#A05DFF]/20">
        <div className="flex items-center gap-2">
          <div className="bg-gradient-to-r from-[#ff9c00] to-[#ff6b00] px-3 py-1 rounded-full text-sm font-bold shadow-lg"
               style={{ boxShadow: '0 0 15px rgba(255, 156, 0, 0.4)' }}>
            💎 {user?.balance.toFixed(0)} ₽
          </div>
        </div>
        <div className="text-xl font-black tracking-wider text-[#A05DFF]"
             style={{ textShadow: '0 0 20px rgba(160, 93, 255, 0.6)' }}>
          РОКЕТКА
        </div>
        <div className="flex items-center gap-2">
          {/* Sound Toggle */}
          <button 
            onClick={() => setSoundEnabled(!soundEnabled)}
            className="w-8 h-8 flex items-center justify-center rounded-full bg-[#1a0a40]/70 hover:bg-[#2d1f4e] transition-all border border-[#A05DFF]/30"
          >
            {soundEnabled ? '🔊' : '🔇'}
          </button>
          {/* Admin toggle */}
          <button
            onClick={() => setIsAdmin(prev => !prev)}
            className={`w-10 h-8 flex items-center justify-center rounded-md bg-[#2b1540]/70 hover:bg-[#3a214f] transition-all border border-[#A05DFF]/20 text-xs ${isAdmin ? 'text-[#ff9c00]' : 'text-[#A05DFF]/70'}`}
          >
            ADM
          </button>
          <span className="text-sm text-[#A05DFF]/70">{user?.username}</span>
          <div className="text-xs text-[#A05DFF]/60 px-2 py-1 bg-[#0b0720]/60 rounded-md">
            👥 Онлайн: <span className="font-bold text-[#ff9c00]">{onlineCount}</span>
          </div>
        </div>
      </header>

      {/* Admin predicted outcome */}
      {isAdmin && phase === 'betting' && nextCrashPoint != null && (
        <div className="px-2 py-1 text-xs text-[#ff9c00] bg-[#0b0720]/80 border-t border-b border-[#A05DFF]/10 text-center">
          <strong>Admin:</strong> Предсказанный исход раунда — {nextCrashPoint}x
        </div>
      )}

      {/* Admin predicted outcome */}

      {/* History Bar - Beautiful Lucky Jet style */}
      {activeTab === 'game' && (
        <div className="px-2 py-2 bg-gradient-to-b from-[#0d0520] to-[#060211]">
          {/* Title */}
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10px] uppercase tracking-wider text-[#A05DFF]/60 font-medium">История раундов</span>
            <span className="text-[10px] text-[#A05DFF]/40">{history.length} игр</span>
          </div>
          
          <div className="relative">
            {/* Mask for fade effect on both sides */}
            <div className="absolute left-0 top-0 bottom-0 w-8 bg-gradient-to-r from-[#060211] to-transparent z-10 pointer-events-none" />
            <div className="absolute right-0 top-0 bottom-0 w-8 bg-gradient-to-l from-[#060211] to-transparent z-10 pointer-events-none" />
            
            <div className="flex gap-2 overflow-x-auto scrollbar-hide scroll-smooth px-2">
              {history.length > 0 ? (
                history.map((h, index) => {
                  const isHigh = h.crash_point >= 10;
                  const isMedium = h.crash_point >= 2 && h.crash_point < 10;
                  const isLow = h.crash_point < 2;
                  
                  return (
                    <div
                      key={`${h.id}-${index}`}
                      className={`relative px-4 py-2 rounded-lg text-sm font-bold whitespace-nowrap transition-all duration-300 ${
                        index === 0 ? 'scale-110 z-20' : ''
                      }`}
                      style={{
                        background: isHigh 
                          ? 'linear-gradient(135deg, #ff9c00 0%, #ff6b00 100%)' 
                          : isMedium 
                            ? 'linear-gradient(135deg, #A05DFF 0%, #7c3aed 100%)'
                            : 'linear-gradient(135deg, #374151 0%, #1f2937 100%)',
                        boxShadow: index === 0 
                          ? isHigh 
                            ? '0 0 20px rgba(255, 156, 0, 0.5), 0 4px 15px rgba(0,0,0,0.3)' 
                            : isMedium 
                              ? '0 0 20px rgba(160, 93, 255, 0.5), 0 4px 15px rgba(0,0,0,0.3)'
                              : '0 4px 15px rgba(0,0,0,0.3)'
                          : '0 2px 8px rgba(0,0,0,0.2)',
                        animation: index === 0 ? 'slideIn 0.4s ease-out' : 'none',
                      }}
                    >
                      {/* Shine effect for high multipliers */}
                      {isHigh && (
                        <div 
                          className="absolute inset-0 rounded-lg overflow-hidden"
                          style={{
                            background: 'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.2) 50%, transparent 100%)',
                            animation: 'shine 2s ease-in-out infinite',
                          }}
                        />
                      )}
                      
                      <span className={`relative z-10 ${isHigh ? 'text-white' : isMedium ? 'text-white' : 'text-gray-300'}`}>
                        {h.crash_point.toFixed(2)}x
                      </span>
                      
                      {/* Icon for special multipliers */}
                      {isHigh && <span className="ml-1">🔥</span>}
                    </div>
                  );
                })
              ) : (
                // Skeleton loader
                <div className="flex gap-2">
                  {[...Array(6)].map((_, i) => (
                    <div 
                      key={i} 
                      className="w-16 h-9 rounded-lg bg-[#1a0a40]/50"
                      style={{ 
                        animation: 'pulse 1.5s ease-in-out infinite',
                        animationDelay: `${i * 0.1}s`,
                      }}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
          
          {/* Stats row */}
          {history.length > 0 && (
            <div className="flex justify-center gap-2 mt-3 text-[10px]">
              <div className="flex items-center gap-1">
                <div className="w-2 h-2 rounded-full bg-[#ff9c00]" />
                <span className="text-gray-400">x10+: {history.filter(h => h.crash_point >= 10).length}</span>
              </div>
              <div className="flex items-center gap-1">
                <div className="w-2 h-2 rounded-full bg-[#A05DFF]" />
                <span className="text-gray-400">x2-10: {history.filter(h => h.crash_point >= 2 && h.crash_point < 10).length}</span>
              </div>
              <div className="flex items-center gap-1">
                <div className="w-2 h-2 rounded-full bg-gray-500" />
                <span className="text-gray-400">&lt;x2: {history.filter(h => h.crash_point < 2).length}</span>
              </div>
            </div>
          )}
          
          <style>{`
            @keyframes slideIn {
              from {
                opacity: 0;
                transform: translateX(-20px) scale(0.8);
              }
              to {
                opacity: 1;
                transform: translateX(0) scale(1.1);
              }
            }
          `}</style>
        </div>
      )}

      {/* Game Area - фиксированная высота для игровой области */}
      {activeTab === 'game' && (
        <div className="relative overflow-hidden" style={{ height: '45vh', minHeight: '280px' }}>
        {/* Confetti Effect */}
        {confetti.length > 0 && (
          <div className="absolute inset-0 pointer-events-none z-50 overflow-hidden">
            {confetti.map((c) => (
              <div
                key={c.id}
                className="absolute top-0"
                style={{
                  left: `${c.x}%`,
                  width: c.size,
                  height: c.size,
                  backgroundColor: c.color,
                  borderRadius: Math.random() > 0.5 ? '50%' : '0',
                  animation: `confetti 3s ease-out forwards`,
                  animationDelay: `${c.delay}s`,
                }}
              />
            ))}
          </div>
        )}
        
        {/* Floating Money */}
        {floatingMoney.map((m) => (
          <div
            key={m.id}
            className="absolute z-50 pointer-events-none text-2xl font-bold text-green-400"
            style={{
              left: `${m.x}%`,
              top: `${m.y}%`,
              animation: 'floatUp 2s ease-out forwards',
              textShadow: '0 0 10px rgba(34, 197, 94, 0.8)',
            }}
          >
            +{m.amount} ₽
          </div>
        ))}
        
        {/* Big Win Overlay - Lucky Jet style */}
        {showBigWin && (
          <div className="absolute inset-0 z-40 flex items-center justify-center bg-[#060211]/80 animate-pulse">
            <div className="text-center animate-win-popup">
              <div className="text-6xl mb-2">🎉</div>
              <div className="text-4xl font-black text-[#ff9c00]" style={{ textShadow: '0 0 30px rgba(255, 156, 0, 0.8), 0 0 60px rgba(255, 156, 0, 0.5)' }}>
                БОЛЬШОЙ ВЫИГРЫШ!
              </div>
              <div className="text-2xl text-white mt-2">x{multiplier.toFixed(2)}</div>
            </div>
          </div>
        )}
        
        {/* Space Background - Lucky Jet Dark Purple Theme */}
        <div className="absolute inset-0" style={{ background: 'radial-gradient(ellipse at center bottom, #1a0a40 0%, #0d0520 40%, #060211 100%)' }}>
          {/* Stars - Lucky Jet style with purple tint */}
          {[...Array(100)].map((_, i) => (
            <div
              key={i}
              className="absolute rounded-full"
              style={{
                width: Math.random() * 3 + 1,
                height: Math.random() * 3 + 1,
                left: `${Math.random() * 100}%`,
                top: `${Math.random() * 70}%`,
                opacity: Math.random() * 0.6 + 0.2,
                background: i % 5 === 0 ? '#A05DFF' : i % 3 === 0 ? '#ff9c00' : '#fff',
                animation: `starTwinkle ${Math.random() * 3 + 2}s ease-in-out infinite`,
                animationDelay: `${Math.random() * 2}s`,
                boxShadow: i % 5 === 0 ? '0 0 6px #A05DFF' : i % 3 === 0 ? '0 0 4px #ff9c00' : 'none',
              }}
            />
          ))}
          
          {/* Lucky Jet style nebula/glow */}
          <div 
            className="absolute rounded-full"
            style={{
              width: '300px',
              height: '300px',
              left: '10%',
              top: '10%',
              background: 'radial-gradient(circle, rgba(160, 93, 255, 0.15) 0%, transparent 70%)',
              filter: 'blur(40px)',
            }}
          />
          <div 
            className="absolute rounded-full"
            style={{
              width: '200px',
              height: '200px',
              right: '15%',
              top: '30%',
              background: 'radial-gradient(circle, rgba(142, 70, 255, 0.1) 0%, transparent 70%)',
              filter: 'blur(30px)',
            }}
          />
        </div>

        {/* Main Game Display */}
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          
          {/* BETTING PHASE */}
          {phase === 'betting' && (
            <>
              <div className="text-gray-300 text-xs mb-2 uppercase tracking-wider">Делайте ставки</div>
              <div className="w-48 h-48 rounded-full bg-[#2B0C58] border-4 border-[#A05DFF] flex flex-col items-center justify-center mb-2 relative pulse-ring">
                <div className="text-7xl font-black text-white countdown-pulse" key={countdown}>
                  {countdown}
                </div>
                <div className="text-[#A05DFF] text-xs uppercase tracking-wider">секунд</div>
              </div>
              {/* Progress Bar - Lucky Jet style */}
              <div className="w-56 h-3 bg-[#161024] rounded-full overflow-hidden mb-2 border border-[#A05DFF]/30">
                <div 
                  className="h-full bg-gradient-to-r from-[#ff9c00] to-[#ff8500] transition-all duration-1000"
                  style={{ width: `${((10 - countdown) / 10) * 100}%` }}
                />
              </div>
            </>
          )}
          
          {/* FLYING PHASE - LUCKY JET STYLE */}
          {phase === 'flying' && (() => {
            // Вычисляем позицию персонажа по траектории (ограничено экраном)
            const progress = Math.min((displayMultiplier - 1) / 2, 1); // 0 до 1 за множитель x3
            const charX = 5 + progress * 75; // 5% до 80% экрана
            const charY = 85 - progress * 70; // 85% до 15% (снизу вверх - больший диапазон)
            
            return (
            <>
              {/* Curved trajectory line */}
              <svg 
                className="absolute inset-0 w-full h-full pointer-events-none"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
              >
                <defs>
                  <linearGradient id="lineGradient" x1="0%" y1="100%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor="#6B21A8" stopOpacity="0.3" />
                    <stop offset="100%" stopColor="#A855F7" stopOpacity="0.8" />
                  </linearGradient>
                </defs>
                <path
                  d={`M 5 90 Q ${5 + progress * 40} ${85 - progress * 35}, ${charX} ${charY}`}
                  fill="none"
                  stroke="url(#lineGradient)"
                  strokeWidth="0.6"
                  strokeLinecap="round"
                />
              </svg>

              {/* Multiplier display */}
              <div className="absolute top-1/2 left-6 -translate-y-1/2 z-20">
                <div 
                  className={`font-black ${
                    multiplier >= 10 ? 'text-[#ff9c00]' : multiplier >= 5 ? 'text-[#ff6b00]' : 'text-[#A05DFF]'
                  }`}
                  style={{
                    fontSize: '4rem',
                    textShadow: '0 0 30px rgba(160, 93, 255, 0.8)',
                  }}
                >
                  x{multiplier.toFixed(2)}
                </div>
              </div>

              {/* Character with glow */}
              <div 
                className="absolute z-10"
                style={{
                  left: `${charX}%`,
                  top: `${charY}%`,
                }}
              >
                {/* Wrapper for wobble animation */}
                <div 
                  className="relative"
                  style={{
                    animation: 'manMove 1.5s ease-in-out infinite',
                  }}
                >
                  {/* Glow behind */}
                  <div 
                    className="absolute rounded-full"
                    style={{
                      width: '80px',
                      height: '80px',
                      left: '50%',
                      top: '50%',
                      transform: 'translate(-50%, -50%)',
                      background: 'radial-gradient(circle, rgba(255, 156, 0, 0.4) 0%, rgba(160, 93, 255, 0.2) 50%, transparent 70%)',
                    }}
                  />
                  
                  {/* Fire trail */}
                  <div 
                    className="absolute"
                    style={{
                      left: '50%',
                      bottom: '-8px',
                      transform: 'translateX(-50%) rotate(20deg)',
                    }}
                  >
                    <div 
                      style={{
                        width: '20px',
                        height: '35px',
                        background: 'linear-gradient(to bottom, #fff 0%, #ff9c00 30%, #ff4500 70%, transparent 100%)',
                        borderRadius: '50%',
                        filter: 'blur(2px)',
                        animation: 'jetFlame 0.1s ease-in-out infinite',
                      }}
                    />
                  </div>
                  
                  {/* Character emoji */}
                  <div 
                    className="text-5xl"
                    style={{ 
                      filter: 'drop-shadow(0 0 15px rgba(255, 156, 0, 0.6))',
                    }}
                  >
                    🧑‍🚀
                  </div>
                </div>
              </div>

              {/* Ground gradient */}
              <div className="absolute bottom-0 left-0 right-0 h-16 pointer-events-none">
                <div className="absolute bottom-0 left-0 right-0 h-full bg-gradient-to-t from-[#0d0520] to-transparent" />
              </div>
              
              {/* Win notification */}
              {dualBets.some(b => b.cashedOut && b.winAmount > 0) && (
                <div className="absolute bottom-20 right-4 px-4 py-2 bg-green-500/20 border border-green-400 rounded-xl z-20">
                  <div className="text-green-400 text-lg font-bold">
                    💰 +{dualBets.filter(b => b.cashedOut).reduce((sum, b) => sum + b.winAmount, 0).toLocaleString()} ₽
                  </div>
                </div>
              )}
            </>
          );
          })()}
          
          {/* CRASHED PHASE - Lucky Jet style */}
          {phase === 'crashed' && (
            <>
              <div className="text-red-500 text-4xl font-black animate-pulse tracking-wider">
                УЛЕТЕЛ!
              </div>
              
              <div className="mt-4 px-6 py-2 bg-red-500/20 border border-red-500/50 rounded-xl">
                <div className="text-red-400 text-3xl font-bold">
                  x{crashPoint.toFixed(2)}
                </div>
              </div>
              
              <div className="text-gray-500 text-xs mt-4 flex items-center gap-2">
                <div className="w-4 h-4 border-2 border-gray-500 border-t-transparent rounded-full animate-spin" />
                Новый раунд через {countdown > 0 ? countdown : '...'} сек...
              </div>
              
              {/* Show win if cashed out */}
              {dualBets.some(b => b.cashedOut && b.winAmount > 0) && (
                <div className="mt-3 px-4 py-2 bg-green-500/20 border-2 border-green-500 rounded-xl">
                  <div className="text-green-400 text-sm font-bold flex items-center justify-center gap-2">
                    <span>🎉</span>
                    <span>Забрали +{dualBets.filter(b => b.cashedOut).reduce((sum, b) => sum + b.winAmount, 0).toLocaleString()} ₽!</span>
                  </div>
                </div>
              )}
              
              <style>{`
                @keyframes explodeParticle {
                  0% { opacity: 1; transform: rotate(var(--rotation)) translateY(0) scale(1); }
                  100% { opacity: 0; transform: rotate(var(--rotation)) translateY(-80px) scale(0.5); }
                }
              `}</style>
            </>
          )}
        </div>
      </div>
      )}

      {/* Top Tab Content */}
      {activeTab === 'top' && (
        <div className="flex-1 p-4 overflow-y-auto">
          <h2 className="text-2xl font-bold mb-4 text-center">🏆 Топ игроков</h2>
          <div className="space-y-2">
            {[1, 2, 3, 4, 5].map((rank) => (
              <div key={rank} className="bg-[#1a3a5c] rounded-xl p-4 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className={`w-8 h-8 rounded-full flex items-center justify-center font-bold ${
                    rank === 1 ? 'bg-yellow-500' : rank === 2 ? 'bg-gray-400' : rank === 3 ? 'bg-orange-600' : 'bg-gray-600'
                  }`}>
                    {rank}
                  </div>
                  <div>
                    <div className="font-bold">Player {rank}</div>
                    <div className="text-sm text-gray-400">{100 - rank * 5} игр</div>
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-yellow-400 font-bold">{(10000 - rank * 1000).toFixed(0)} ₽</div>
                  <div className="text-sm text-green-400">Выигрыш</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Profile Tab Content */}
      {activeTab === 'profile' && (
        <div className="flex-1 p-4 overflow-y-auto">
          <h2 className="text-2xl font-bold mb-4 text-center">👤 Профиль</h2>
          <div className="bg-[#1a3a5c] rounded-xl p-6 mb-4">
            <div className="text-center mb-4">
              <div className="text-5xl mb-2">👤</div>
              <div className="text-xl font-bold">{user?.username || 'Guest'}</div>
              <div className="text-sm text-gray-400">ID: {user?.telegram_id}</div>
            </div>
            <div className="grid grid-cols-2 gap-4 mt-6">
              <div className="bg-[#0d1d33] rounded-lg p-3 text-center">
                <div className="text-2xl font-bold text-yellow-400">{user?.balance.toFixed(0)} ₽</div>
                <div className="text-sm text-gray-400">Баланс</div>
              </div>
              <div className="bg-[#0d1d33] rounded-lg p-3 text-center">
                <div className="text-2xl font-bold text-blue-400">{user?.total_bets || 0}</div>
                <div className="text-sm text-gray-400">Ставок</div>
              </div>
              <div className="bg-[#0d1d33] rounded-lg p-3 text-center">
                <div className="text-2xl font-bold text-green-400">{user?.total_wins || 0}</div>
                <div className="text-sm text-gray-400">Побед</div>
              </div>
              <div className="bg-[#1a0a40] rounded-lg p-3 text-center border border-[#A05DFF]/20">
                <div className="text-2xl font-bold text-[#A05DFF]">
                  {user?.total_bets ? ((user.total_wins / user.total_bets) * 100).toFixed(0) : 0}%
                </div>
                <div className="text-sm text-[#A05DFF]/60">Винрейт</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Bet Panel - Lucky Jet style */}
      {activeTab === 'game' && (
        <div className="bg-[#0d0520] p-1 rounded-t-2xl flex flex-col gap-1 max-h-[35vh] overflow-y-auto border-t border-[#A05DFF]/20">
        {error && (
          <div className="mb-3 p-2 bg-red-500/20 border border-red-500/50 rounded-lg text-red-400 text-center text-sm">
            {error}
          </div>
        )}

        {/* Dual Bet Slots - Lucky Jet style */}
        <div className="flex gap-1">
        {([1, 2] as const).map((slot) => {
          const bet = dualBets[slot - 1];
          return (
            <div 
              key={slot} 
              className={`flex-1 min-w-0 flex flex-col rounded-xl p-2 transition-all duration-300 ${
                activeBetSlot === slot 
                  ? 'bg-gradient-to-br from-[#2d1f4e] to-[#1a0a40] ring-2 ring-[#A05DFF]/60' 
                  : 'bg-[#1a0a40]/80'
              } ${bet.hasBet ? 'border border-green-500/40' : 'border border-[#A05DFF]/20'}`}
              onClick={() => setActiveBetSlot(slot)}
              style={{ boxShadow: activeBetSlot === slot ? '0 0 20px rgba(160, 93, 255, 0.2)' : 'none', maxHeight: '30vh', overflowY: 'auto' }}
            >
              <div className="flex items-center justify-between mb-1 min-w-0">
                <div className="text-xs text-[#A05DFF]/70 font-bold uppercase tracking-wider truncate">Слот {slot}</div>
                {bet.hasBet && (
                  <div className="flex items-center gap-1 text-green-400 text-xs font-bold animate-pulse">
                    <span className="w-2 h-2 bg-green-400 rounded-full"></span>
                    В игре
                  </div>
                )}
              </div>
              
              {/* Preset Buttons - Lucky Jet orange accent */}
              <div className="grid grid-cols-4 gap-0.5 mb-1 min-w-0">
                {PRESET_BETS.map(preset => (
                  <button
                    key={preset}
                    onClick={(e) => { e.stopPropagation(); setPresetBet(slot, preset); }}
                    disabled={bet.hasBet}
                    className={`py-1 px-1 rounded-lg text-xs sm:text-sm font-bold transition-all duration-200 ${
                      bet.amount === preset && !bet.hasBet
                        ? 'bg-gradient-to-r from-[#ff9c00] to-[#ff6b00] text-white shadow-lg'
                        : 'bg-[#2d1f4e]/60 text-[#A05DFF]/80 border border-[#A05DFF]/20 hover:bg-[#A05DFF]/20'
                    }`}
                    style={{ boxShadow: bet.amount === preset && !bet.hasBet ? '0 0 15px rgba(255, 156, 0, 0.3)' : 'none' }}
                  >
                    {preset >= 1000 ? `${(preset / 1000).toFixed(0)}K` : preset}
                  </button>
                ))}
              </div>

              {/* Bet Amount Control - Lucky Jet style */}
              <div className="flex gap-1 mb-1">
                <button 
                  onClick={(e) => { e.stopPropagation(); adjustBet(slot, -10); }}
                  className="w-8 h-8 flex items-center justify-center text-base sm:text-base font-bold hover:bg-[#A05DFF]/30 transition-all disabled:opacity-30 active:scale-90 bg-[#2d1f4e]/70 rounded-lg border border-[#A05DFF]/30"
                  disabled={bet.hasBet || phase === 'flying'}
                >
                  −
                </button>
                <div className="flex-1 min-w-0 flex items-center justify-center font-bold text-sm sm:text-base bg-[#2d1f4e]/50 rounded-lg relative overflow-hidden border border-[#A05DFF]/20">
                  <span className="count-up text-white truncate text-sm sm:text-base">{bet.amount}</span>
                  <span className="text-[#A05DFF]/60 ml-1 text-xs sm:text-sm">₽</span>
                </div>
                <button 
                  onClick={(e) => { e.stopPropagation(); adjustBet(slot, 10); }}
                  className="w-8 h-8 flex items-center justify-center text-base sm:text-base font-bold hover:bg-[#A05DFF]/30 transition-all disabled:opacity-30 active:scale-90 bg-[#1a3a5c]/50 rounded-lg ripple"
                  disabled={bet.hasBet || phase === 'flying'}
                >
                  +
                </button>
              </div>

              {/* Auto settings row - horizontal layout */}
              <div className="flex flex-row gap-1 mb-1 min-w-0 items-center">
                {/* Автоставка toggle */}
                <div className="flex-1 min-w-0 flex items-center gap-1 bg-[#2d1f4e]/40 rounded-lg px-1 py-1 border border-[#A05DFF]/20">
                  <span className="text-[10px] sm:text-xs text-[#A05DFF]/70 truncate">Автоставка</span>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setDualBets(prev => {
                        const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
                        updated[slot - 1] = { ...updated[slot - 1], autoBet: !updated[slot - 1].autoBet };
                        return updated;
                      });
                    }}
                    aria-pressed={bet.autoBet}
                    className={`w-3 h-3 flex items-center justify-center rounded-sm transition-all font-medium text-[8px] border ${
                      bet.autoBet ? 'bg-[#A05DFF] text-white border-transparent' : 'bg-[#1a0a40] text-[#A05DFF]/70 border-[#A05DFF]/20'
                    }`}
                  >
                    <span className="select-none text-[8px]">{bet.autoBet ? '✓' : ''}</span>
                  </button>
                </div>
                
                {/* Автовывод toggle */}
                <div className="flex-1 min-w-0 flex items-center gap-1 bg-[#2d1f4e]/40 rounded-lg px-1 py-1 border border-[#A05DFF]/20">
                  <span className="text-[10px] sm:text-xs text-[#A05DFF]/70 truncate">Автовывод</span>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setDualBets(prev => {
                        const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
                        updated[slot - 1] = { ...updated[slot - 1], autoWithdraw: !updated[slot - 1].autoWithdraw };
                        return updated;
                      });
                    }}
                    aria-pressed={bet.autoWithdraw}
                    className={`w-3 h-3 flex items-center justify-center rounded-sm transition-all font-medium text-[8px] border ${
                      bet.autoWithdraw ? 'bg-[#ff9c00] text-white border-transparent' : 'bg-[#1a0a40] text-[#A05DFF]/70 border-[#A05DFF]/20'
                    }`}
                  >
                    <span className="select-none text-[8px]">{bet.autoWithdraw ? '✓' : ''}</span>
                  </button>
                </div>
              </div>

              {/* Auto Cashout - ручной ввод множителя */}
              {bet.autoWithdraw && (
                <div className="flex gap-1 mb-1 items-center">
                  <span className="text-[10px] sm:text-xs text-[#A05DFF]/70">Вывод при x</span>
                  <input
                    type="number"
                    step="0.1"
                    min="1.1"
                    max="100"
                    value={bet.autoCashout}
                    onChange={(e) => {
                      const val = parseFloat(e.target.value);
                      if (!isNaN(val) && val >= 1.1) {
                        setDualBets(prev => {
                          const updated: [DualBet, DualBet] = [...prev] as [DualBet, DualBet];
                          updated[slot - 1] = { ...updated[slot - 1], autoCashout: val };
                          return updated;
                        });
                      }
                    }}
                    disabled={bet.hasBet}
                    className="w-16 h-7 bg-[#2d1f4e]/60 rounded text-center text-xs sm:text-sm font-bold text-[#ff9c00] border border-[#A05DFF]/30 focus:border-[#ff9c00] focus:outline-none"
                    onClick={(e) => e.stopPropagation()}
                  />
                </div>
              )}

              {/* Action Buttons - Lucky Jet style */}
              <div className="flex gap-1">
                {/* BETTING PHASE */}
                {phase === 'betting' && !bet.hasBet && (
                  <button
                    onClick={(e) => { e.stopPropagation(); handlePlaceBet(slot); }}
                    disabled={!user || bet.amount > (user?.balance || 0)}
                    className={`flex-1 py-2 text-xs sm:text-sm uppercase tracking-wider font-bold rounded-xl transition-all transform active:scale-95 ${
                      user && bet.amount <= user.balance
                        ? 'bg-gradient-to-r from-[#A05DFF] to-[#8e46ff] hover:from-[#b172ff] hover:to-[#A05DFF] pulse-ring'
                        : 'bg-[#2d1f4e]/50 opacity-50 cursor-not-allowed'
                    }`}
                    style={{ boxShadow: user && bet.amount <= user.balance ? '0 0 20px rgba(160, 93, 255, 0.4)' : 'none' }}
                  >
                    🎰 ПОСТАВИТЬ
                  </button>
                )}

                {/* BETTING PHASE - HAS BET */}
                {phase === 'betting' && bet.hasBet && (
                  <button
                    onClick={(e) => { e.stopPropagation(); handleCancelBet(slot); }}
                    className="flex-1 py-2 bg-gradient-to-r from-red-600 to-red-700 rounded-xl font-bold text-xs sm:text-sm uppercase tracking-wider hover:from-red-700 hover:to-red-800 transition-all transform active:scale-95"
                    style={{ boxShadow: '0 0 15px rgba(239, 68, 68, 0.3)' }}
                  >
                    ❌ ОТМЕНИТЬ
                  </button>
                )}

                {/* FLYING PHASE - NO BET */}
                {phase === 'flying' && !bet.hasBet && (
                  <div className="flex-1 py-2 bg-[#2d1f4e]/40 rounded-xl flex items-center justify-center text-xs sm:text-sm text-[#A05DFF]/60 font-medium border border-[#A05DFF]/10">
                    <span className="animate-pulse">⏳ Ожидание...</span>
                  </div>
                )}

                {/* FLYING PHASE - HAS BET, NOT CASHED */}
                {phase === 'flying' && bet.hasBet && !bet.cashedOut && (
                  <button
                    onClick={(e) => { e.stopPropagation(); handleCashout(slot); }}
                    className="flex-1 py-2 bg-gradient-to-r from-green-500 to-emerald-600 hover:from-green-600 hover:to-emerald-700 rounded-xl font-bold transition-all transform active:scale-95 animate-pulse"
                    style={{ boxShadow: '0 0 25px rgba(34, 197, 94, 0.5)' }}
                  >
                    <div className="flex flex-col items-center">
                      <span className="font-bold text-sm sm:text-base">💰 ЗАБРАТЬ</span>
                      <span className="text-[10px] sm:text-xs font-medium opacity-90">+{Math.floor(bet.amount * multiplier)} ₽</span>
                    </div>
                  </button>
                )}

                {/* FLYING PHASE - CASHED OUT */}
                {phase === 'flying' && bet.hasBet && bet.cashedOut && (
                  <div 
                    className="flex-1 py-2 bg-green-500/20 border-2 border-green-400 rounded-xl flex flex-col items-center justify-center animate-win-popup"
                    style={{ boxShadow: '0 0 20px rgba(34, 197, 94, 0.3), inset 0 0 15px rgba(34, 197, 94, 0.1)' }}
                  >
                    <span className="text-green-400 font-bold text-xs">✓ Выведено!</span>
                    <span className="text-green-300 text-[10px] font-medium">+{bet.winAmount} ₽</span>
                  </div>
                )}

                {/* CRASHED PHASE - Lucky Jet style */}
                {phase === 'crashed' && (
                  <div className={`flex-1 py-2 rounded-lg flex items-center justify-center text-xs font-medium ${
                    bet.hasBet && !bet.cashedOut 
                      ? 'bg-red-500/20 text-red-400 border border-red-500/30' 
                      : bet.cashedOut 
                        ? 'bg-green-500/20 text-green-400 border border-green-500/30' 
                        : 'bg-[#2d1f4e]/40 text-[#A05DFF]/60 border border-[#A05DFF]/10'
                  }`}>
                    {bet.hasBet && !bet.cashedOut ? '😢 Проиграли' : bet.cashedOut ? '🎉 +' + bet.winAmount : 'Скоро...'}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        </div>

        {/* Server Hash - Lucky Jet style (under slots) */}
        <div className="text-[10px] text-[#A05DFF]/40 text-center font-mono mt-2">
          Hash: {serverHash.slice(0, 6)}...{serverHash.slice(-6)}
        </div>

        {/* Footer - Lucky Jet style (under slots) */}
        <div className="flex justify-center items-center gap-2 text-[10px] text-[#A05DFF]/40 mt-1">
          <span>💎 Telegram</span>
          <span>•</span>
          <span>🚀 Рокетка</span>
        </div>
        
        {/* Текущие участники (живые ставки) */}
        {currentParticipants.length > 0 && (
          <div className="mt-3">
            <div className="text-sm font-bold text-[#A05DFF] mb-2">Текущие ставки</div>
            <div className="flex gap-2 overflow-x-auto pr-2">
              {currentParticipants.map((p, i) => (
                <div key={`${p.name}-${p.amount}-${i}`} className="px-3 py-2 bg-[#0b0720]/60 rounded-lg text-[12px] min-w-[140px]" style={{ transition: 'transform 220ms ease-out, opacity 220ms ease-out' }}>
                  <div className="font-semibold">{p.name === (user?.username || 'You') ? 'Вы' : p.name}</div>
                  <div className="text-[12px] text-[#A05DFF]/50">Ставка: {p.amount} ₽</div>
                  <div className={`text-[12px] ${p.cashedOut ? 'text-green-300' : 'text-yellow-300'}`}>Цель: {p.cashoutAt}x</div>
                  {p.cashedOut && <div className="text-[12px] text-green-300">+{p.winAmount} ₽</div>}
                </div>
              ))}
            </div>
          </div>
        )}
        
        {/* History with participants (under slots) */}
        <div className="mt-3 border-t border-[#A05DFF]/10 pt-2">
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm font-bold text-[#A05DFF]">История и участники</span>
            <button className="text-xs text-[#A05DFF]/60" onClick={() => setHistory([])}>Очистить</button>
          </div>

          <div className="space-y-2 max-h-40 overflow-y-auto pr-2">
            {history.map((h, idx) => (
              <div key={`hist-${h.id}-${idx}`} className="bg-[#0b0720]/60 p-2 rounded-lg flex flex-col gap-1">
                <div className="flex justify-between text-xs text-[#A05DFF]/60">
                  <div>#{h.id.toString().slice(-4)} — {h.crash_point}x</div>
                  <div>{new Date(h.created_at).toLocaleTimeString()}</div>
                </div>
                <div className="flex gap-2 overflow-x-auto py-1">
                  {(h.participants || []).slice(0, 6).map((p: Participant, idx: number) => (
                    <div key={`${p.name}-${p.amount}-${idx}`} className="px-2 py-1 bg-[#1a0a40]/50 rounded-md text-[11px] flex flex-col items-start">
                      <div className="font-medium">{p.name}</div>
                      <div className="text-[11px] text-[#A05DFF]/50">Ставка: {p.amount} ₽</div>
                      {p.cashedOut ? (
                        <div className="text-[11px] text-green-300">Закрылся: {p.cashoutAt}x — +{p.winAmount} ₽</div>
                      ) : (
                        <div className="text-[11px] text-red-300">Проиграл: -{p.amount} ₽ (цель {p.cashoutAt}x)</div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      )}

      {/* Bottom Navigation - Lucky Jet style */}
       <nav className="fixed bottom-0 left-0 right-0 bg-[#0d0520] border-t border-[#A05DFF]/20 flex"
         style={{ boxShadow: '0 -4px 20px rgba(6, 2, 17, 0.8)' }}>
        <button
          onClick={() => setActiveTab('top')}
          className={`flex-1 py-3 flex flex-col items-center gap-1 transition-all ${
            activeTab === 'top' ? 'text-[#ff9c00]' : 'text-[#A05DFF]/50'
          }`}
          style={{ textShadow: activeTab === 'top' ? '0 0 10px rgba(255, 156, 0, 0.5)' : 'none' }}
        >
          <span className="text-xl">🏆</span>
          <span className="text-xs font-bold">ТОП</span>
        </button>
        <button
          onClick={() => setActiveTab('game')}
          className={`flex-1 py-3 flex flex-col items-center gap-1 transition-all ${
            activeTab === 'game' ? 'text-[#A05DFF]' : 'text-[#A05DFF]/50'
          }`}
          style={{ textShadow: activeTab === 'game' ? '0 0 15px rgba(160, 93, 255, 0.6)' : 'none' }}
        >
          <span className="text-xl">🚀</span>
          <span className="text-xs font-bold">ИГРА</span>
        </button>
        <button
          onClick={() => setActiveTab('profile')}
          className={`flex-1 py-3 flex flex-col items-center gap-1 transition-all ${
            activeTab === 'profile' ? 'text-[#ff9c00]' : 'text-[#A05DFF]/50'
          }`}
          style={{ textShadow: activeTab === 'profile' ? '0 0 10px rgba(255, 156, 0, 0.5)' : 'none' }}
        >
          <span className="text-xl">👤</span>
          <span className="text-xs font-bold">ПРОФИЛЬ</span>
        </button>
      </nav>
    </div>
  );
}

export default App
