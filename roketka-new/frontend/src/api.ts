// В продакшне API на том же IP но на порту 8002
const isCodespace = typeof window !== 'undefined' && window.location.hostname.includes('.app.github.dev');
const isProd = !isCodespace && typeof window !== 'undefined' && window.location.port !== '9001' && window.location.port !== '5173';
const API_URL = isProd ? `${window.location.protocol}//${window.location.hostname}:8002` : '';

export const api = {
  // Auth
  async auth(telegramId: number, username?: string, firstName?: string) {
    const res = await fetch(`${API_URL}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        telegram_id: telegramId,
        username,
        first_name: firstName,
      }),
    });
    return res.json();
  },

  // User
  async getUser(telegramId: number) {
    const res = await fetch(`${API_URL}/api/user/${telegramId}`);
    return res.json();
  },

  async addBalance(telegramId: number, amount: number) {
    const res = await fetch(`${API_URL}/api/user/${telegramId}/add-balance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount }),
    });
    return res.json();
  },

  // Game
  async getCurrentGame() {
    const res = await fetch(`${API_URL}/api/game/current`);
    return res.json();
  },

  async createGame() {
    const res = await fetch(`${API_URL}/api/game/new`, { method: 'POST' });
    return res.json();
  },

  async startGame(gameId: number) {
    const res = await fetch(`${API_URL}/api/game/${gameId}/start`, { method: 'POST' });
    return res.json();
  },

  async crashGame(gameId: number) {
    const res = await fetch(`${API_URL}/api/game/${gameId}/crash`, { method: 'POST' });
    return res.json();
  },

  async getHistory(limit = 20) {
    const res = await fetch(`${API_URL}/api/game/history?limit=${limit}`);
    return res.json();
  },

  // Bets
  async placeBet(telegramId: number, amount: number, autoCashout?: number) {
    const res = await fetch(`${API_URL}/api/bet?telegram_id=${telegramId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount,
        auto_cashout: autoCashout,
      }),
    });
    return res.json();
  },

  async cashout(betId: number, multiplier?: number) {
    const opts: RequestInit = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
    if (typeof multiplier === 'number') {
      opts.body = JSON.stringify({ multiplier });
    } else {
      opts.body = JSON.stringify({});  // Пустой body чтобы сервер использовал свой множитель
    }
    const res = await fetch(`${API_URL}/api/bet/${betId}/cashout`, opts);
    const data = await res.json();
    if (!res.ok) {
      // Возвращаем объект с detail для отображения ошибки
      return { error: true, detail: data.detail || 'Ошибка кешаута', status: res.status };
    }
    return data;
  },

  async getActiveBet(telegramId: number) {
    const res = await fetch(`${API_URL}/api/bet/active/${telegramId}`);
    if (res.status === 200) {
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    }
    return null;
  },
};
