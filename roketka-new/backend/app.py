"""
@file app.py
@description Backend API для Roketka Crash Game

Основные эндпоинты:
- POST /auth: авторизация/регистрация
- GET /user/{telegram_id}: получить данные пользователя
- POST /bet: сделать ставку
- POST /bet/{bet_id}/cancel: отменить ставку
- POST /bet/{bet_id}/cashout: забрать выигрыш
- GET /rounds/state: текущее состояние раунда
- GET /history: история раундов

Админ API (/admin/*):
- GET /admin/stats: статистика платформы
- GET /admin/users: список пользователей
- POST /admin/user/{id}/balance: изменить баланс
- GET /admin/games: история игр

Игровая логика:
- RoundManager: управление раундами (betting → flying → crashed)
- Crash point: 97% RTP, распределение 1.0x - 100x+
- Фазы: betting (5сек), flying (до crash), crashed (3сек)

Модели (в SQLite):
- User: пользователь (balance, stats, deposits)
- Game: раунд (crash_point, status, timestamps)
- Bet: ставка (amount, profit, status, cashout_multiplier)

Telegram Stars:
- POST /stars/invoice: создать счёт
- POST /stars/webhook: обработка оплаты

TON Connect:
- POST /ton/verify: проверка транзакции
"""
from fastapi import FastAPI, HTTPException, Depends, Body, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from sqlmodel import SQLModel, Field, Session, create_engine, select
from typing import Optional, List
from datetime import datetime
from pydantic import BaseModel
import random
import asyncio
from typing import Dict, Any
import httpx
import hashlib
import hmac

# ===== КОНФИГУРАЦИЯ TON =====
DEPOSIT_WALLET = "UQBTDTjTTuI6g70NrIE97cpTMKVyS_HhFY4BiFL-KeXzfu4K"  # Ваш кошелёк для приёма платежей
TON_TO_RUB = 500  # Курс: 1 TON = 500 RUB
TON_API_URL = "https://toncenter.com/api/v2"  # TON Center API

# ===== КОНФИГУРАЦИЯ TELEGRAM STARS =====
BOT_TOKEN = "8512563352:AAF2kpCfPnXf705r_8zwYFYwnSSDJlWw6E4"
STARS_TO_RUB = 1  # Курс: 1 Star = 1 RUB

# ===== БАЗА ДАННЫХ =====
DATABASE_URL = "sqlite:///./rocket.db"
engine = create_engine(DATABASE_URL, echo=False)


def create_db_and_tables():
    SQLModel.metadata.create_all(engine)


# ===== МОДЕЛИ =====

class User(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    telegram_id: int = Field(unique=True, index=True)
    username: Optional[str] = None
    first_name: Optional[str] = None
    last_name: Optional[str] = None
    photo_url: Optional[str] = None  # Фото профиля из Telegram
    balance: float = 10.0  # Стартовый баланс 10₽
    total_bets: int = 0
    total_wins: int = 0
    total_losses: int = 0
    total_wagered: float = 0.0  # Общая сумма ставок
    total_won_amount: float = 0.0  # Общая сумма выигрышей
    total_lost_amount: float = 0.0  # Общая сумма проигрышей
    total_deposited: float = 0.0  # Общая сумма пополнений (в рублях)
    total_deposited_ton: float = 0.0  # Пополнения через TON (в TON)
    total_deposited_stars: int = 0  # Пополнения через Stars (в звёздах)
    created_at: datetime = Field(default_factory=datetime.utcnow)
    last_activity: Optional[datetime] = None  # Последняя активность


class Game(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    crash_point: float  # Множитель краша (1.00 - 100.00)
    status: str = "waiting"  # waiting, flying, crashed
    created_at: datetime = Field(default_factory=datetime.utcnow)
    crashed_at: Optional[datetime] = None


class Bet(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id")
    game_id: int = Field(foreign_key="game.id")
    amount: float
    auto_cashout: Optional[float] = None  # Авто-вывод на множителе
    cashed_out_at: Optional[float] = None  # На каком множителе вывел
    profit: float = 0.0
    status: str = "active"  # active, won, lost
    created_at: datetime = Field(default_factory=datetime.utcnow)


class Deposit(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id")
    telegram_id: int = Field(index=True)
    tx_hash: str = Field(unique=True, index=True)  # Хэш транзакции
    amount_ton: float  # Сумма в TON
    amount_rub: float  # Сумма в рублях
    status: str = "pending"  # pending, confirmed, failed
    created_at: datetime = Field(default_factory=datetime.utcnow)
    confirmed_at: Optional[datetime] = None


class Withdrawal(SQLModel, table=True):
    """Заявка на вывод TON"""
    id: Optional[int] = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id")
    telegram_id: int = Field(index=True)
    wallet_address: str  # Адрес TON кошелька для вывода
    amount_rct: float  # Сумма в RCT (монетах)
    amount_ton: float  # Сумма в TON
    status: str = "pending"  # pending, approved, rejected, completed
    admin_comment: Optional[str] = None  # Комментарий админа
    tx_hash: Optional[str] = None  # Хэш транзакции отправки
    created_at: datetime = Field(default_factory=datetime.utcnow)
    processed_at: Optional[datetime] = None


# ===== СХЕМЫ =====

class UserCreate(BaseModel):
    telegram_id: int
    username: Optional[str] = None
    first_name: Optional[str] = None
    last_name: Optional[str] = None
    photo_url: Optional[str] = None


class UserRead(BaseModel):
    id: int
    telegram_id: int
    username: Optional[str]
    first_name: Optional[str]
    last_name: Optional[str]
    balance: float
    total_bets: int
    total_wins: int
    total_won_amount: float = 0.0  # Общая сумма выигрышей для уровня


class BetCreate(BaseModel):
    amount: float
    auto_cashout: Optional[float] = None


class BetRead(BaseModel):
    id: int
    amount: float
    auto_cashout: Optional[float]
    cashed_out_at: Optional[float]
    profit: float
    status: str


class GameRead(BaseModel):
    id: int
    crash_point: Optional[float]  # Скрыто до краша
    status: str
    created_at: datetime


class GameHistory(BaseModel):
    id: int
    crash_point: float
    created_at: datetime


# Схемы для вывода TON
class WithdrawRequest(BaseModel):
    telegram_id: int
    wallet_address: str
    amount_rct: float  # Сумма в RCT (монетах)


class WithdrawResponse(BaseModel):
    status: str  # success, error, pending
    message: str
    withdrawal_id: Optional[int] = None
    amount_ton: Optional[float] = None
    new_balance: Optional[float] = None


class WithdrawalInfo(BaseModel):
    id: int
    wallet_address: str
    amount_rct: float
    amount_ton: float
    status: str
    admin_comment: Optional[str] = None
    created_at: datetime
    processed_at: Optional[datetime] = None


# ===== УТИЛИТЫ =====

def get_session():
    with Session(engine) as session:
        yield session


def generate_crash_point() -> float:
    """
    Генерация точки краша с house edge ~3%
    Распределение: чаще низкие множители, реже высокие
    """
    e = 2 ** 52
    h = random.getrandbits(52)
    
    if h % 33 == 0:  # ~3% мгновенный краш
        return 1.00
    
    result = (100 * e - h) / (e - h)
    crash = max(1.00, result / 100)
    return round(min(crash, 100.0), 2)


# ===== ПРИЛОЖЕНИЕ =====

app = FastAPI(title="Рокетка Казино API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Текущая игра (в продакшене - Redis/WebSocket)
current_game: Optional[Game] = None

# WebSocket / round manager (in-memory)
class RoundManager:
    def __init__(self):
        self.connections: List[WebSocket] = []
        self.bets: Dict[int, Dict[str, Any]] = {}  # bet_id -> bet info
        self.current_game: Optional[Game] = None
        self.current_game_id: Optional[int] = None  # Надёжное хранение ID текущей игры
        self.current_crash_point: Optional[float] = None  # Сохраняем crash_point отдельно
        self.current_status: str = "waiting"  # waiting, flying, crashed
        self.crash_points: Dict[int, float] = {}  # game_id -> crash_point (надёжное хранение)
        self._task: Optional[asyncio.Task] = None
        self._running: bool = False
        self.lock = asyncio.Lock()
        self.current_multiplier: float = 1.0
        self.countdown: int = 0  # Countdown for waiting phase

    async def connect(self, ws: WebSocket):
        await ws.accept()
        self.connections.append(ws)

    def disconnect(self, ws: WebSocket):
        if ws in self.connections:
            self.connections.remove(ws)

    async def broadcast(self, message: dict):
        dead: List[WebSocket] = []
        for ws in list(self.connections):
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        for d in dead:
            self.disconnect(d)

    async def on_place_bet(self, bet_info: dict):
        # store in-memory and broadcast
        async with self.lock:
            self.bets[bet_info['bet_id']] = bet_info
            print(f"[on_place_bet] Added bet {bet_info['bet_id']} for {bet_info.get('username')}. Total bets: {len(self.bets)}")
        await self.broadcast({"type": "bet_placed", "bet": bet_info})

    async def process_auto_cashouts(self, game_id: int, multiplier: float):
        """Find active bets with auto_cashout <= multiplier and cash them out."""
        with Session(engine) as session:
            bets_to_cash = session.exec(
                select(Bet).where(Bet.game_id == game_id, Bet.status == "active", Bet.auto_cashout != None, Bet.auto_cashout <= multiplier)
            ).all()
            results = []
            for b in bets_to_cash:
                b.cashed_out_at = b.auto_cashout
                profit = b.amount * (b.auto_cashout or multiplier)
                b.profit = profit
                b.status = "won"
                session.add(b)
                user = session.get(User, b.user_id)
                username = user.username if user else f'Player_{b.user_id}'
                if user:
                    user.balance += profit
                    user.total_wins += 1
                    user.total_won_amount = (user.total_won_amount or 0) + profit
                    session.add(user)
                results.append({
                    'bet_id': b.id,
                    'user_id': b.user_id,
                    'username': username,
                    'amount': b.amount,
                    'cashed_out_at': b.cashed_out_at,
                    'profit': b.profit,
                })
                # Update in-memory bets to mark as cashed out
                if b.id in self.bets:
                    self.bets[b.id]['cashed_out'] = True
                    self.bets[b.id]['cashed_out_at'] = b.cashed_out_at
                    self.bets[b.id]['profit'] = b.profit
            session.commit()

        # broadcast results
        for r in results:
            await self.broadcast({"type": "bet_cashed", "bet": r})

    async def manual_cashout(self, bet_id: int, multiplier: float):
        """Manually cash out a bet at given multiplier (called from endpoint)."""
        import time
        # Use lock to prevent race with crash_game_sync
        async with self.lock:
            # Check game status — allow cashout during flying OR within 1 second after crash
            if not self.current_game:
                return None
            
            is_flying = self.current_game.status == "flying"
            crash_time = getattr(self, 'crash_time', None)
            grace_period = 1.0  # 1 секунда grace period после краша
            in_grace_period = crash_time and (time.time() - crash_time) < grace_period
            
            if not is_flying and not in_grace_period:
                return None
            
            with Session(engine) as session:
                bet = session.get(Bet, bet_id)
                if not bet or bet.status != "active":
                    return None
                # perform cashout
                bet.cashed_out_at = multiplier
                profit = bet.amount * multiplier
                bet.profit = profit
                bet.status = "won"
                session.add(bet)
                user = session.get(User, bet.user_id)
                # Формируем отображаемое имя (имя + фамилия)
                display_name = ' '.join(filter(None, [user.first_name if user else None, user.last_name if user else None])) or (user.username if user else None) or f'Player_{bet.user_id}'
                if user:
                    user.balance += profit
                    user.total_wins += 1
                    user.total_won_amount = (user.total_won_amount or 0) + profit
                    user.last_activity = datetime.utcnow()
                    session.add(user)
                session.commit()
                # log cashout
                try:
                    print(f"BET_CASHED bet_id={bet.id} user_id={bet.user_id} cashed_out_at={bet.cashed_out_at} profit={bet.profit} time={datetime.utcnow().timestamp()}")
                except Exception:
                    pass
                
                # Update in-memory bets to mark as cashed out
                if bet.id in self.bets:
                    self.bets[bet.id]['cashed_out'] = True
                    self.bets[bet.id]['cashed_out_at'] = bet.cashed_out_at
                    self.bets[bet.id]['profit'] = bet.profit
                
                return {
                    'bet_id': bet.id,
                    'user_id': bet.user_id,
                    'username': display_name,
                    'amount': bet.amount,
                    'cashed_out_at': bet.cashed_out_at,
                    'profit': bet.profit,
                }

    def load_state_from_db(self):
        """Load current non-crashed game and active bets from DB into memory."""
        with Session(engine) as session:
            # find last non-crashed game (waiting or flying)
            g = session.exec(
                select(Game).where(Game.status != "crashed").order_by(Game.created_at.desc()).limit(1)
            ).first()
            if g:
                self.current_game = g
                self.current_crash_point = float(g.crash_point)  # Сохраняем отдельно!
                self.current_status = g.status  # Сохраняем статус!
                # load active bets for that game
                active_bets = session.exec(select(Bet).where(Bet.game_id == g.id, Bet.status == "active")).all()
                for b in active_bets:
                    user = session.get(User, b.user_id)
                    display_name = ' '.join(filter(None, [user.first_name if user else None, user.last_name if user else None])) or (user.username if user else None) or f'user_{b.user_id}'
                    self.bets[b.id] = {
                        'bet_id': b.id,
                        'user_id': b.user_id,
                        'username': display_name,
                        'amount': b.amount,
                        'auto_cashout': b.auto_cashout,
                        'game_id': b.game_id,
                    }
                return True
        return False

    async def run(self):
        # Prevent multiple concurrent runs
        if self._running:
            return
        self._running = True
        # Main loop: waiting -> flying -> crash
        while True:
            # record current task
            try:
                self._task = asyncio.current_task()
            except Exception:
                self._task = None
            # Create new game in DB
            await asyncio.sleep(0.05)
            # create game synchronously in thread
            def create_game_sync():
                with Session(engine) as session:
                    crash_point = generate_crash_point()
                    game = Game(crash_point=crash_point, status="waiting")
                    session.add(game)
                    session.commit()
                    session.refresh(game)
                    # Возвращаем id и crash_point явно (примитивы!)
                    return int(game.id), float(crash_point)

            game_id, crash_pt = await asyncio.to_thread(create_game_sync)
            # Создаём простой объект для совместимости
            class SimpleGame:
                def __init__(self, gid, cp):
                    self.id = gid
                    self.crash_point = cp
                    self.status = "waiting"
            
            game = SimpleGame(game_id, crash_pt)
            self.current_game = game
            self.current_crash_point = crash_pt  # Используем явно сохранённое значение
            self.current_game_id = game_id  # Надёжное хранение ID
            self.crash_points[game_id] = crash_pt  # Надёжное хранение crash_point
            self.current_status = "waiting"
            saved_crash = crash_pt  # Сохраняем локально для использования во всём раунде
            # Betting phase
            self.countdown = 10
            await self.broadcast({"type": "round_waiting", "game_id": game.id, "countdown": self.countdown})
            while self.countdown > 0:
                await asyncio.sleep(1)
                self.countdown -= 1
                await self.broadcast({"type": "countdown", "countdown": self.countdown})

            # Start flying
            # update status in DB and in memory
            import logging
            logging.warning(f"[BEFORE FLYING] current_crash_point={self.current_crash_point} saved_crash={saved_crash}")
            def start_game_sync(gid: int):
                with Session(engine) as session:
                    g = session.get(Game, gid)
                    g.status = "flying"
                    session.add(g)
                    session.commit()
            await asyncio.to_thread(start_game_sync, game.id)
            self.current_game.status = "flying"  # Update in-memory status
            self.current_status = "flying"
            # DEBUG: проверяем что crash_point сохранён
            import sys
            print(f"[FLYING START] game_id={game.id} current_crash_point={self.current_crash_point}", file=sys.stderr, flush=True)

            # Flying: simulate multiplier until crash
            import time as time_module
            start = asyncio.get_event_loop().time()
            self.flight_start_time = time_module.time()  # Unix timestamp for client sync
            
            # Отправляем round_start ПОСЛЕ установки flight_start_time
            await self.broadcast({
                "type": "round_start", 
                "game_id": game.id,
                "flight_start_time": self.flight_start_time,
                "server_time": time_module.time()
            })
            
            # Используем сохранённый crash_point (не из ORM!)
            crash_point = saved_crash
            elapsed = 0.0
            multiplier = 1.0
            while multiplier < crash_point:
                await asyncio.sleep(0.05)  # 50ms — быстрое обновление для плавности
                elapsed = asyncio.get_event_loop().time() - start
                multiplier = float(round((2.71828 ** (elapsed * 0.09)), 2))  # Чуть медленнее
                self.current_multiplier = multiplier
                if multiplier >= crash_point:
                    multiplier = crash_point
                    await self.broadcast({"type": "multiplier", "multiplier": multiplier})
                    # process any auto cashouts that equal crash point
                    try:
                        await self.process_auto_cashouts(game.id, multiplier)
                    except Exception:
                        pass
                    break
                # Отправляем множитель всем клиентам
                await self.broadcast({"type": "multiplier", "multiplier": multiplier})
                # process auto cashouts at this multiplier
                try:
                    await self.process_auto_cashouts(game.id, multiplier)
                except Exception:
                    pass

            # Crash: mark game crashed and process bets
            # Use lock to prevent race with manual_cashout
            import time as time_mod
            async with self.lock:
                self.crash_time = time_mod.time()  # Save crash time for grace period
                self.current_game.status = "crashed"  # Update in-memory status FIRST before DB
                self.current_status = "crashed"
                
                def crash_game_sync(gid: int, crash_p: float):
                    with Session(engine) as session:
                        g = session.get(Game, gid)
                        g.status = "crashed"
                        g.crashed_at = datetime.utcnow()
                        session.add(g)
                        # НЕ помечаем ставки как lost сразу - даём grace period
                        session.commit()
                        return True

                await asyncio.to_thread(crash_game_sync, game.id, crash_point)
            
            # Ждём grace period перед пометкой ставок как lost
            await asyncio.sleep(1.5)  # 1.5 секунды grace period
            
            # Теперь помечаем оставшиеся активные ставки как lost
            def mark_lost_sync(gid: int):
                with Session(engine) as session:
                    active_bets = session.exec(select(Bet).where(Bet.game_id == gid, Bet.status == "active")).all()
                    for b in active_bets:
                        b.status = "lost"
                        session.add(b)
                        # Обновляем статистику проигрышей пользователя
                        user = session.get(User, b.user_id)
                        if user:
                            user.total_losses = (user.total_losses or 0) + 1
                            user.total_lost_amount = (user.total_lost_amount or 0) + b.amount
                            session.add(user)
                    session.commit()
            
            await asyncio.to_thread(mark_lost_sync, game.id)

            # prepare participants list from in-memory bets
            participants = []
            async with self.lock:
                for bid, b in list(self.bets.items()):
                    participants.append({
                        "name": b.get("username", "guest"),
                        "amount": b.get("amount", 0),
                        "cashoutAt": b.get("auto_cashout") or 0,
                        "cashedOut": False,
                        "winAmount": 0,
                    })
                # clear bets for next round
                self.bets.clear()

            await self.broadcast({"type": "crash", "game_id": game.id, "crash_point": crash_point, "participants": participants})
            # pause before next round (10 seconds to see crash result) with countdown
            self.countdown = 10
            await self.broadcast({"type": "crashed_countdown", "countdown": self.countdown})
            while self.countdown > 0:
                await asyncio.sleep(1)
                self.countdown -= 1
                await self.broadcast({"type": "crashed_countdown", "countdown": self.countdown})


round_manager = RoundManager()


@app.on_event("startup")
async def on_startup():
    create_db_and_tables()
    # restore state from DB if any, then start round manager loop
    try:
        round_manager.load_state_from_db()
    except Exception:
        pass
    # Start the round manager as a background task (avoid duplicate tasks)
    if not round_manager._task or round_manager._task.done():
        round_manager._task = asyncio.create_task(round_manager.run())
        print("[startup] RoundManager task created")
    else:
        print("[startup] RoundManager already running")


# ===== ПОЛЬЗОВАТЕЛИ =====

@app.post("/api/auth", response_model=UserRead)
def auth_user(data: UserCreate, session: Session = Depends(get_session)):
    """Авторизация/регистрация через Telegram"""
    user = session.exec(
        select(User).where(User.telegram_id == data.telegram_id)
    ).first()
    
    if not user:
        user = User(
            telegram_id=data.telegram_id,
            username=data.username,
            first_name=data.first_name,
            last_name=data.last_name,
            photo_url=data.photo_url,
        )
        session.add(user)
        session.commit()
        session.refresh(user)
    else:
        # Обновляем данные существующего пользователя
        user.username = data.username or user.username
        user.first_name = data.first_name or user.first_name
        user.last_name = data.last_name or user.last_name
        if data.photo_url:
            user.photo_url = data.photo_url
        session.add(user)
        session.commit()
        session.refresh(user)
    
    return UserRead(
        id=user.id,
        telegram_id=user.telegram_id,
        username=user.username,
        first_name=user.first_name,
        last_name=user.last_name,
        balance=user.balance,
        total_bets=user.total_bets,
        total_wins=user.total_wins,
        total_won_amount=user.total_won_amount or 0.0,
    )


class TelegramLoginData(BaseModel):
    id: int
    first_name: Optional[str] = None
    last_name: Optional[str] = None
    username: Optional[str] = None
    photo_url: Optional[str] = None
    auth_date: int
    hash: str


@app.post("/api/telegram-login", response_model=UserRead)
def telegram_login(data: TelegramLoginData, session: Session = Depends(get_session)):
    """Авторизация через Telegram Login Widget"""
    import time
    
    # Проверяем, что auth_date не слишком старый (24 часа)
    current_time = int(time.time())
    if current_time - data.auth_date > 86400:
        raise HTTPException(status_code=401, detail="Данные авторизации устарели")
    
    # Проверяем подпись
    # Формируем data-check-string
    check_data = {
        'auth_date': data.auth_date,
        'first_name': data.first_name,
        'id': data.id,
        'last_name': data.last_name,
        'photo_url': data.photo_url,
        'username': data.username,
    }
    # Убираем None значения и hash
    check_data = {k: v for k, v in check_data.items() if v is not None}
    
    # Сортируем и формируем строку
    data_check_string = '\n'.join([f"{k}={v}" for k, v in sorted(check_data.items())])
    
    # Создаём секретный ключ из токена бота
    secret_key = hashlib.sha256(BOT_TOKEN.encode()).digest()
    
    # Проверяем hash
    calculated_hash = hmac.new(secret_key, data_check_string.encode(), hashlib.sha256).hexdigest()
    
    if calculated_hash != data.hash:
        raise HTTPException(status_code=401, detail="Неверная подпись данных")
    
    # Авторизация успешна - ищем или создаём пользователя
    user = session.exec(
        select(User).where(User.telegram_id == data.id)
    ).first()
    
    if not user:
        user = User(
            telegram_id=data.id,
            username=data.username,
            first_name=data.first_name,
            last_name=data.last_name,
            photo_url=data.photo_url,
            last_activity=datetime.utcnow(),
        )
        session.add(user)
        session.commit()
        session.refresh(user)
    else:
        # Обновляем данные
        if data.username:
            user.username = data.username
        if data.first_name:
            user.first_name = data.first_name
        if data.last_name:
            user.last_name = data.last_name
        if data.photo_url:
            user.photo_url = data.photo_url
        user.last_activity = datetime.utcnow()
        session.add(user)
        session.commit()
        session.refresh(user)
    
    return UserRead(
        id=user.id,
        telegram_id=user.telegram_id,
        username=user.username,
        first_name=user.first_name,
        last_name=user.last_name,
        balance=user.balance,
        total_bets=user.total_bets,
        total_wins=user.total_wins,
        total_won_amount=user.total_won_amount or 0.0,
    )


@app.get("/api/user/{telegram_id}", response_model=UserRead)
def get_user(telegram_id: int, session: Session = Depends(get_session)):
    user = session.exec(
        select(User).where(User.telegram_id == telegram_id)
    ).first()
    if not user:
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    
    return UserRead(
        id=user.id,
        telegram_id=user.telegram_id,
        username=user.username,
        first_name=user.first_name,
        last_name=user.last_name,
        balance=user.balance,
        total_bets=user.total_bets,
        total_wins=user.total_wins,
        total_won_amount=user.total_won_amount or 0.0,
    )


@app.post("/api/user/{telegram_id}/add-balance")
def add_balance(
    telegram_id: int,
    amount: float = Body(..., embed=True),
    session: Session = Depends(get_session),
):
    """Пополнение баланса (для тестов)"""
    user = session.exec(
        select(User).where(User.telegram_id == telegram_id)
    ).first()
    if not user:
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    
    user.balance += amount
    session.add(user)
    session.commit()
    
    return {"balance": user.balance}


# ===== ДЕПОЗИТЫ TON =====

class DepositRequest(BaseModel):
    telegram_id: int
    tx_hash: str
    amount_ton: float


class DepositResponse(BaseModel):
    status: str
    message: str
    amount_rub: Optional[float] = None
    new_balance: Optional[float] = None


async def verify_ton_transaction(tx_hash: str, expected_amount: float) -> dict:
    """Проверка транзакции через TON Center API"""
    try:
        async with httpx.AsyncClient() as client:
            # Получаем информацию о транзакции
            response = await client.get(
                f"{TON_API_URL}/getTransactions",
                params={
                    "address": DEPOSIT_WALLET,
                    "limit": 50,
                    "archival": "true"
                },
                timeout=30
            )
            
            if response.status_code != 200:
                return {"valid": False, "error": "API error"}
            
            data = response.json()
            if not data.get("ok"):
                return {"valid": False, "error": "API returned error"}
            
            transactions = data.get("result", [])
            
            for tx in transactions:
                # Проверяем хэш транзакции
                tx_id = tx.get("transaction_id", {})
                current_hash = tx_id.get("hash", "")
                
                if current_hash == tx_hash:
                    # Нашли транзакцию
                    in_msg = tx.get("in_msg", {})
                    value = int(in_msg.get("value", 0)) / 1e9  # Конвертируем из наноTON
                    
                    # Проверяем сумму (с небольшой погрешностью на комиссию)
                    if abs(value - expected_amount) < 0.01:
                        # Получаем комментарий транзакции
                        message = in_msg.get("message", "")
                        return {
                            "valid": True,
                            "amount": value,
                            "message": message,
                            "from_address": in_msg.get("source", "")
                        }
                    else:
                        return {"valid": False, "error": f"Amount mismatch: expected {expected_amount}, got {value}"}
            
            return {"valid": False, "error": "Transaction not found"}
            
    except Exception as e:
        return {"valid": False, "error": str(e)}


@app.post("/api/deposit/verify", response_model=DepositResponse)
async def verify_deposit(
    request: DepositRequest,
    session: Session = Depends(get_session)
):
    """Проверка и зачисление депозита TON"""
    
    # Проверяем, не обработана ли уже эта транзакция
    existing = session.exec(
        select(Deposit).where(Deposit.tx_hash == request.tx_hash)
    ).first()
    
    if existing:
        if existing.status == "confirmed":
            return DepositResponse(
                status="already_processed",
                message="Эта транзакция уже зачислена",
                amount_rub=existing.amount_rub
            )
        elif existing.status == "pending":
            return DepositResponse(
                status="pending",
                message="Транзакция ещё обрабатывается"
            )
    
    # Находим пользователя
    user = session.exec(
        select(User).where(User.telegram_id == request.telegram_id)
    ).first()
    
    if not user:
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    
    # Создаём запись о депозите
    amount_rub = request.amount_ton * TON_TO_RUB
    deposit = Deposit(
        user_id=user.id,
        telegram_id=request.telegram_id,
        tx_hash=request.tx_hash,
        amount_ton=request.amount_ton,
        amount_rub=amount_rub,
        status="pending"
    )
    session.add(deposit)
    session.commit()
    
    # Проверяем транзакцию через TON API
    verification = await verify_ton_transaction(request.tx_hash, request.amount_ton)
    
    if verification.get("valid"):
        # Транзакция подтверждена - зачисляем баланс
        deposit.status = "confirmed"
        deposit.confirmed_at = datetime.utcnow()
        user.balance += amount_rub
        user.total_deposited += amount_rub
        user.total_deposited_ton += request.amount_ton  # Учёт TON отдельно
        
        session.add(deposit)
        session.add(user)
        session.commit()
        session.refresh(user)
        
        return DepositResponse(
            status="success",
            message=f"Баланс пополнен на {amount_rub:.0f} ₽",
            amount_rub=amount_rub,
            new_balance=user.balance
        )
    else:
        # Транзакция не найдена или невалидна
        # Оставляем в pending - можно проверить позже
        return DepositResponse(
            status="pending",
            message=f"Транзакция ещё не подтверждена: {verification.get('error', 'unknown')}"
        )


@app.post("/api/deposit/manual", response_model=DepositResponse)
def manual_deposit(
    request: DepositRequest,
    session: Session = Depends(get_session)
):
    """Ручное зачисление депозита (упрощённый вариант без проверки API)"""
    print(f"[DEPOSIT] Received: telegram_id={request.telegram_id}, tx_hash={request.tx_hash[:20]}..., amount={request.amount_ton} TON")
    
    # Проверяем, не обработана ли уже эта транзакция
    existing = session.exec(
        select(Deposit).where(Deposit.tx_hash == request.tx_hash)
    ).first()
    
    if existing:
        print(f"[DEPOSIT] Already processed: {request.tx_hash[:20]}")
        return DepositResponse(
            status="already_processed",
            message="Эта транзакция уже обработана",
            amount_rub=existing.amount_rub
        )
    
    # Находим пользователя
    user = session.exec(
        select(User).where(User.telegram_id == request.telegram_id)
    ).first()
    
    if not user:
        print(f"[DEPOSIT] User not found: {request.telegram_id}")
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    
    # Зачисляем баланс
    amount_rub = request.amount_ton * TON_TO_RUB
    print(f"[DEPOSIT] Processing: {request.amount_ton} TON = {amount_rub} RUB for user {user.telegram_id}")
    
    deposit = Deposit(
        user_id=user.id,
        telegram_id=request.telegram_id,
        tx_hash=request.tx_hash,
        amount_ton=request.amount_ton,
        amount_rub=amount_rub,
        status="confirmed",
        confirmed_at=datetime.utcnow()
    )
    
    user.balance += amount_rub
    user.total_deposited += amount_rub
    user.total_deposited_ton += request.amount_ton  # Учёт TON отдельно
    
    session.add(deposit)
    session.add(user)
    session.commit()
    session.refresh(user)
    
    print(f"[DEPOSIT] Success! New balance: {user.balance}")
    
    return DepositResponse(
        status="success",
        message=f"Баланс пополнен на {amount_rub:.0f} ₽",
        amount_rub=amount_rub,
        new_balance=user.balance
    )


@app.get("/api/deposits/{telegram_id}")
def get_deposits(
    telegram_id: int,
    session: Session = Depends(get_session)
):
    """История депозитов пользователя"""
    deposits = session.exec(
        select(Deposit).where(Deposit.telegram_id == telegram_id).order_by(Deposit.created_at.desc())
    ).all()
    
    return [
        {
            "id": d.id,
            "amount_ton": d.amount_ton,
            "amount_rub": d.amount_rub,
            "status": d.status,
            "created_at": d.created_at.isoformat(),
            "tx_hash": d.tx_hash[:8] + "..." + d.tx_hash[-8:] if len(d.tx_hash) > 20 else d.tx_hash
        }
        for d in deposits
    ]


# ===== ВЫВОД TON =====

# Минимальная сумма вывода в RCT
MIN_WITHDRAWAL_RCT = 2500  # 2500 RCT = 5 TON

# Курс: 1 TON = 500 RCT
RCT_TO_TON = 500


@app.post("/api/withdraw", response_model=WithdrawResponse)
async def request_withdrawal(
    request: WithdrawRequest,
    session: Session = Depends(get_session)
):
    """Создание заявки на вывод TON"""
    
    # Находим пользователя
    user = session.exec(
        select(User).where(User.telegram_id == request.telegram_id)
    ).first()
    
    if not user:
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    
    # Проверка минимальной суммы
    if request.amount_rct < MIN_WITHDRAWAL_RCT:
        return WithdrawResponse(
            status="error",
            message=f"Минимальная сумма вывода: {MIN_WITHDRAWAL_RCT} Ⓜ"
        )
    
    # Проверка баланса
    if user.balance < request.amount_rct:
        return WithdrawResponse(
            status="error",
            message="Недостаточно средств на балансе"
        )
    
    # Проверка адреса кошелька (базовая)
    if not request.wallet_address or len(request.wallet_address) < 40:
        return WithdrawResponse(
            status="error",
            message="Некорректный адрес кошелька TON"
        )
    
    # Проверка на pending заявки
    pending_withdrawal = session.exec(
        select(Withdrawal).where(
            Withdrawal.telegram_id == request.telegram_id,
            Withdrawal.status == "pending"
        )
    ).first()
    
    if pending_withdrawal:
        return WithdrawResponse(
            status="error",
            message="У вас уже есть активная заявка на вывод"
        )
    
    # Конвертация RCT в TON
    amount_ton = request.amount_rct / RCT_TO_TON
    
    # Списываем баланс
    user.balance -= request.amount_rct
    
    # Создаём заявку на вывод
    withdrawal = Withdrawal(
        user_id=user.id,
        telegram_id=request.telegram_id,
        wallet_address=request.wallet_address,
        amount_rct=request.amount_rct,
        amount_ton=amount_ton,
        status="pending"
    )
    
    session.add(withdrawal)
    session.add(user)
    session.commit()
    session.refresh(withdrawal)
    session.refresh(user)
    
    return WithdrawResponse(
        status="success",
        message=f"Заявка на вывод {amount_ton:.2f} TON создана",
        withdrawal_id=withdrawal.id,
        amount_ton=amount_ton,
        new_balance=user.balance
    )


@app.get("/api/withdraw/{telegram_id}")
async def get_withdrawals(
    telegram_id: int,
    session: Session = Depends(get_session)
):
    """Получение истории выводов пользователя"""
    
    withdrawals = session.exec(
        select(Withdrawal).where(Withdrawal.telegram_id == telegram_id).order_by(Withdrawal.created_at.desc())
    ).all()
    
    return [
        {
            "id": w.id,
            "wallet_address": w.wallet_address[:8] + "..." + w.wallet_address[-4:],
            "amount_rct": w.amount_rct,
            "amount_ton": w.amount_ton,
            "status": w.status,
            "admin_comment": w.admin_comment,
            "created_at": w.created_at.isoformat(),
            "processed_at": w.processed_at.isoformat() if w.processed_at else None
        }
        for w in withdrawals
    ]


@app.get("/api/withdraw/{telegram_id}/pending")
async def get_pending_withdrawal(
    telegram_id: int,
    session: Session = Depends(get_session)
):
    """Проверка активной заявки на вывод"""
    
    pending = session.exec(
        select(Withdrawal).where(
            Withdrawal.telegram_id == telegram_id,
            Withdrawal.status == "pending"
        )
    ).first()
    
    if pending:
        return {
            "has_pending": True,
            "withdrawal": {
                "id": pending.id,
                "amount_rct": pending.amount_rct,
                "amount_ton": pending.amount_ton,
                "wallet_address": pending.wallet_address[:8] + "..." + pending.wallet_address[-4:],
                "created_at": pending.created_at.isoformat()
            }
        }
    
    return {"has_pending": False}


# ===== TELEGRAM STARS =====

class StarsInvoiceRequest(BaseModel):
    telegram_id: int
    amount: int  # Количество звёзд


@app.post("/api/stars/invoice")
async def create_stars_invoice(
    request: StarsInvoiceRequest,
    session: Session = Depends(get_session)
):
    """Создание инвойса для оплаты Stars через Telegram"""
    
    if not BOT_TOKEN:
        return {"status": "error", "error": "Bot token not configured"}
    
    # Находим пользователя
    user = session.exec(
        select(User).where(User.telegram_id == request.telegram_id)
    ).first()
    
    if not user:
        return {"status": "error", "error": "User not found"}
    
    amount_rub = request.amount * STARS_TO_RUB
    
    # Создаём инвойс через Telegram Bot API
    payload = {
        "title": "Пополнение баланса",
        "description": f"Пополнение на {amount_rub} ₽ ({request.amount} ⭐)",
        "payload": f"deposit_{user.telegram_id}_{request.amount}_{int(datetime.utcnow().timestamp())}",
        "provider_token": "",  # Для Stars оставляем пустым
        "currency": "XTR",  # XTR = Telegram Stars
        "prices": [{"label": "Пополнение", "amount": request.amount}]
    }
    
    try:
        async with httpx.AsyncClient() as client:
            response = await client.post(
                f"https://api.telegram.org/bot{BOT_TOKEN}/createInvoiceLink",
                json=payload
            )
            data = response.json()
            
            if data.get("ok"):
                return {
                    "status": "success",
                    "invoice_link": data["result"],
                    "amount_stars": request.amount,
                    "amount_rub": amount_rub
                }
            else:
                print(f"[STARS] Error creating invoice: {data}")
                return {
                    "status": "error",
                    "error": data.get("description", "Failed to create invoice")
                }
    except Exception as e:
        print(f"[STARS] Exception: {e}")
        return {"status": "error", "error": str(e)}


@app.post("/api/stars/webhook")
async def stars_webhook(
    data: dict = Body(...),
    session: Session = Depends(get_session)
):
    """Webhook для обработки successful_payment от Telegram"""
    print(f"[STARS WEBHOOK] Received: {data}")
    
    # Telegram отправляет update с pre_checkout_query или message.successful_payment
    
    # Pre-checkout query - нужно подтвердить
    if "pre_checkout_query" in data:
        query = data["pre_checkout_query"]
        query_id = query["id"]
        
        async with httpx.AsyncClient() as client:
            await client.post(
                f"https://api.telegram.org/bot{BOT_TOKEN}/answerPreCheckoutQuery",
                json={"pre_checkout_query_id": query_id, "ok": True}
            )
        
        return {"status": "ok"}
    
    # Successful payment - зачисляем баланс
    if "message" in data and "successful_payment" in data["message"]:
        payment = data["message"]["successful_payment"]
        telegram_id = data["message"]["from"]["id"]
        total_amount = payment["total_amount"]  # В Stars
        invoice_payload = payment["invoice_payload"]
        
        print(f"[STARS] Payment success: {total_amount} stars from user {telegram_id}")
        
        # Находим пользователя
        user = session.exec(
            select(User).where(User.telegram_id == telegram_id)
        ).first()
        
        if user:
            amount_rub = total_amount * STARS_TO_RUB
            
            # Создаём запись о депозите
            deposit = Deposit(
                user_id=user.id,
                telegram_id=telegram_id,
                tx_hash=f"stars_{invoice_payload}",
                amount_ton=0,  # Не TON
                amount_rub=amount_rub,
                status="confirmed",
                confirmed_at=datetime.utcnow()
            )
            
            user.balance += amount_rub
            user.total_deposited += amount_rub
            user.total_deposited_stars += total_amount  # Учёт Stars отдельно
            
            session.add(deposit)
            session.add(user)
            session.commit()
            
            print(f"[STARS] Balance updated: +{amount_rub} RUB ({total_amount} stars), new balance: {user.balance}")
        
        return {"status": "ok"}
    
    return {"status": "ok"}


# ===== ИГРЫ =====

@app.post("/api/game/new", response_model=GameRead)
def create_game(session: Session = Depends(get_session)):
    """Создать новую игру"""
    crash_point = generate_crash_point()
    game = Game(crash_point=crash_point, status="waiting")
    session.add(game)
    session.commit()
    session.refresh(game)

    # Set in server-authoritative round manager
    round_manager.current_game = game
    # clear any in-memory bets for safety
    round_manager.bets = {}

    return GameRead(
        id=game.id,
        crash_point=None,  # Скрываем до краша
        status=game.status,
        created_at=game.created_at,
    )


@app.get("/api/game/current", response_model=GameRead)
def get_current_game(session: Session = Depends(get_session)):
    """Получить текущую игру"""
    # Prefer round_manager authoritative state
    if round_manager.current_game:
        # Refresh from DB to avoid detached session issues
        game_id = round_manager.current_game.id
        g = session.get(Game, game_id)
        if g:
            return GameRead(
                id=g.id,
                crash_point=g.crash_point if g.status == "crashed" else None,
                status=g.status,
                created_at=g.created_at,
            )
    
    # No current game, create one
    crash_point = generate_crash_point()
    game = Game(crash_point=crash_point, status="waiting")
    session.add(game)
    session.commit()
    session.refresh(game)
    round_manager.current_game = game

    return GameRead(
        id=game.id,
        crash_point=None,
        status=game.status,
        created_at=game.created_at,
    )


@app.post("/api/game/{game_id}/start")
def start_game(game_id: int, session: Session = Depends(get_session)):
    """Запустить игру (ракета взлетает)"""
    game = session.get(Game, game_id)
    if not game:
        raise HTTPException(status_code=404, detail="Игра не найдена")

    game.status = "flying"
    session.add(game)
    session.commit()

    round_manager.current_game = game

    return {"status": "flying", "game_id": game.id}


@app.post("/api/game/{game_id}/crash")
def crash_game(game_id: int, session: Session = Depends(get_session)):
    """Завершить игру (ракета упала)"""
    game = session.get(Game, game_id)
    if not game:
        raise HTTPException(status_code=404, detail="Игра не найдена")

    game.status = "crashed"
    game.crashed_at = datetime.utcnow()
    session.add(game)

    # Все активные ставки проигрывают
    bets = session.exec(
        select(Bet).where(Bet.game_id == game_id, Bet.status == "active")
    ).all()

    for bet in bets:
        bet.status = "lost"
        session.add(bet)
        # lightweight logging for debugging timing issues
        try:
            print(f"BET_LOST bet_id={bet.id} game_id={game_id} time={datetime.utcnow().timestamp()}")
        except Exception:
            pass

    session.commit()

    # Создаём новую игру
    new_game = Game(crash_point=generate_crash_point(), status="waiting")
    session.add(new_game)
    session.commit()
    session.refresh(new_game)
    round_manager.current_game = new_game

    # clear in-memory bets for new round
    round_manager.bets = {}

    return {
        "status": "crashed",
        "crash_point": game.crash_point,
        "new_game_id": new_game.id,
    }


@app.get("/api/game/history", response_model=List[GameHistory])
def get_game_history(limit: int = 25, session: Session = Depends(get_session)):
    """История последних игр"""
    games = session.exec(
        select(Game)
        .where(Game.status == "crashed")
        .order_by(Game.created_at.desc())
        .limit(limit)
    ).all()
    
    return [
        GameHistory(id=g.id, crash_point=g.crash_point, created_at=g.created_at)
        for g in games
    ]


# ===== СТАВКИ =====

@app.post("/api/bet", response_model=BetRead)
def place_bet(
    telegram_id: int,
    data: BetCreate,
    session: Session = Depends(get_session),
):
    """Сделать ставку"""
    # Use server-authoritative round manager current game
    user = session.exec(
        select(User).where(User.telegram_id == telegram_id)
    ).first()
    if not user:
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    
    if data.amount <= 0:
        raise HTTPException(status_code=400, detail="Сумма должна быть > 0")
    
    if user.balance < data.amount:
        raise HTTPException(status_code=400, detail="Недостаточно средств")
    
    if not round_manager.current_game or round_manager.current_game.status != "waiting":
        raise HTTPException(status_code=400, detail="Сейчас нельзя делать ставки")
    
    # Списываем баланс
    user.balance -= data.amount
    user.total_bets += 1
    user.total_wagered = (user.total_wagered or 0) + data.amount
    user.last_activity = datetime.utcnow()
    session.add(user)
    
    # Создаём ставку
    bet = Bet(
        user_id=user.id,
        game_id=round_manager.current_game.id,
        amount=data.amount,
        auto_cashout=data.auto_cashout,
    )
    session.add(bet)
    session.commit()
    session.refresh(bet)
    # lightweight logging for debugging timing issues
    try:
        print(f"BET_PLACED bet_id={bet.id} user_id={user.id} amount={bet.amount} auto_cashout={bet.auto_cashout} game_id={round_manager.current_game.id if round_manager.current_game else None} time={datetime.utcnow().timestamp()}")
    except Exception:
        pass
    # Add bet to round_manager.bets directly (sync)
    # Формируем отображаемое имя (имя + фамилия)
    display_name = ' '.join(filter(None, [user.first_name, user.last_name])) or user.username or f'user_{user.id}'
    bet_info = {
        'bet_id': bet.id,
        'user_id': user.id,
        'username': display_name,
        'amount': bet.amount,
        'auto_cashout': bet.auto_cashout,
        'game_id': round_manager.current_game.id if round_manager.current_game else None,
    }
    round_manager.bets[bet.id] = bet_info
    print(f"[place_bet] Added bet {bet.id} for {bet_info['username']}. Total bets: {len(round_manager.bets)}")
    
    # Broadcast via background task
    try:
        asyncio.get_running_loop().create_task(round_manager.broadcast({"type": "bet_placed", "bet": bet_info}))
    except RuntimeError:
        pass  # No running loop, skip broadcast

    return BetRead(
        id=bet.id,
        amount=bet.amount,
        auto_cashout=bet.auto_cashout,
        cashed_out_at=bet.cashed_out_at,
        profit=bet.profit,
        status=bet.status,
    )


@app.post("/api/bet/{bet_id}/cancel")
async def cancel_bet(bet_id: int, session: Session = Depends(get_session)):
    """Отменить ставку во время фазы ставок — вернуть деньги"""
    bet = session.get(Bet, bet_id)
    if not bet:
        raise HTTPException(status_code=404, detail="Ставка не найдена")
    
    if bet.status != "active":
        raise HTTPException(status_code=400, detail="Ставка уже сыграна")
    
    # Проверяем что раунд ещё в фазе ставок
    if not round_manager.current_game or round_manager.current_game.status != "waiting":
        raise HTTPException(status_code=400, detail="Отмена возможна только во время ставок")
    
    # Возвращаем деньги
    user = session.get(User, bet.user_id)
    if user:
        user.balance += bet.amount
        session.add(user)
    
    # Помечаем ставку как отменённую
    bet.status = "cancelled"
    session.add(bet)
    session.commit()
    
    # Удаляем из in-memory bets
    if bet_id in round_manager.bets:
        del round_manager.bets[bet_id]
        print(f"[cancel_bet] Removed bet {bet_id} from bets. Total bets: {len(round_manager.bets)}")
    
    return {"status": "cancelled", "refunded": bet.amount, "new_balance": user.balance if user else 0}


@app.post("/api/bet/{bet_id}/cashout")
async def cashout_bet(
    bet_id: int,
    multiplier: Optional[float] = Body(None, embed=True),
    session: Session = Depends(get_session),
):
    """Вывести ставку на текущем множителе"""
    import time as time_mod
    print(f"[CASHOUT] bet_id={bet_id} multiplier={multiplier} time={datetime.utcnow().timestamp()}")
    
    bet = session.get(Bet, bet_id)
    if not bet:
        print(f"[CASHOUT] bet not found")
        raise HTTPException(status_code=404, detail="Ставка не найдена")
    
    print(f"[CASHOUT] bet.status={bet.status}")
    if bet.status != "active":
        raise HTTPException(status_code=400, detail="Ставка уже сыграла")
    
    game = session.get(Game, bet.game_id)
    if not game:
        raise HTTPException(status_code=400, detail="Игра не найдена")

    # Проверяем статус через RoundManager (с grace period)
    is_flying = round_manager.current_status == "flying"
    crash_time = getattr(round_manager, 'crash_time', None)
    grace_period = 1.0  # 1 секунда grace period после краша
    in_grace_period = crash_time and (time_mod.time() - crash_time) < grace_period
    
    if not is_flying and not in_grace_period:
        raise HTTPException(status_code=400, detail="Игра уже завершена")

    # determine multiplier to cash out at: prefer RoundManager current multiplier
    use_multiplier = multiplier
    if use_multiplier is None:
        try:
            if round_manager.current_game and round_manager.current_game.id == game.id:
                use_multiplier = round_manager.current_multiplier
        except Exception:
            use_multiplier = None

    if use_multiplier is None:
        raise HTTPException(status_code=400, detail="Текущий множитель неизвестен")

    # Проверяем что множитель не больше crash_point
    # Используем crash_point из RoundManager (актуальный), а не из БД
    crash_point = round_manager.current_crash_point or game.crash_point or 999.0
    print(f"[CASHOUT] use_multiplier={use_multiplier} crash_point={crash_point} rm.crash_point={round_manager.current_crash_point} game.crash_point={game.crash_point}")
    
    # Разрешаем кешаут если множитель <= crash_point (с небольшим допуском на погрешность)
    if use_multiplier > crash_point + 0.01:
        raise HTTPException(status_code=400, detail=f"Ракета уже упала на {crash_point}x!")

    # perform manual cashout via round_manager helper
    result = await round_manager.manual_cashout(bet_id, use_multiplier)
    if not result:
        raise HTTPException(status_code=400, detail="Не удалось выполнить кешаут")

    # broadcast cashout to clients
    try:
        await round_manager.broadcast({"type": "bet_cashed", "bet": result})
    except Exception:
        pass

    return {"status": "won", "multiplier": use_multiplier, "profit": result['profit'], "bet": result}


@app.get("/api/bet/active/{telegram_id}", response_model=Optional[BetRead])
def get_active_bet(telegram_id: int, session: Session = Depends(get_session)):
    """Получить активную ставку пользователя"""
    # use round_manager authoritative current game
    
    user = session.exec(
        select(User).where(User.telegram_id == telegram_id)
    ).first()
    if not user:
        return None
    
    if not round_manager.current_game:
        return None

    bet = session.exec(
        select(Bet).where(
            Bet.user_id == user.id,
            Bet.game_id == round_manager.current_game.id,
            Bet.status == "active",
        )
    ).first()
    
    if not bet:
        return None
    
    return BetRead(
        id=bet.id,
        amount=bet.amount,
        auto_cashout=bet.auto_cashout,
        cashed_out_at=bet.cashed_out_at,
        profit=bet.profit,
        status=bet.status,
    )


@app.websocket("/ws/rounds")
async def ws_rounds(ws: WebSocket):
    await round_manager.connect(ws)
    try:
        while True:
            # keep connection alive; client may send pings
            data = await ws.receive_text()
            # ignore or respond to ping
            if data == 'ping':
                await ws.send_text('pong')
    except WebSocketDisconnect:
        round_manager.disconnect(ws)


@app.get("/api/rounds/state")
async def rounds_state():
    """Return lightweight current round state for polling fallback."""
    import time
    
    status = round_manager.current_status
    crash_pt = round_manager.current_crash_point
    
    # Format participants from bets
    participants_list = []
    for bet in round_manager.bets.values():
        cashed_out = bet.get("cashed_out", False)
        cashed_out_at = bet.get("cashed_out_at") or bet.get("auto_cashout") or 0
        profit = bet.get("profit", 0)
        participants_list.append({
            "name": bet.get("username") or "guest",
            "amount": bet.get("amount", 0),
            "cashoutAt": cashed_out_at,
            "cashedOut": cashed_out,
            "winAmount": profit if cashed_out else 0,
        })
    
    print(f"[rounds_state] bets count: {len(round_manager.bets)}, participants: {len(participants_list)}")
    
    state = {
        "game_id": round_manager.current_game_id,
        "status": status,
        "multiplier": float(round_manager.current_multiplier if hasattr(round_manager, 'current_multiplier') else 1.0),
        "countdown": round_manager.countdown if hasattr(round_manager, 'countdown') else 0,
        "crash_point": crash_pt if status == "crashed" else None,
        "next_crash_point": crash_pt if status == "waiting" else None,  # Только во время ожидания!
        "participants": participants_list,
        "server_time": time.time(),
        "flight_start_time": getattr(round_manager, 'flight_start_time', None),
    }
    return state


# ===== HEALTH CHECK =====

@app.get("/api/ping")
def ping():
    return {"message": "🚀 Рокетка Казино работает!"}


# ===== АДМИН ПАНЕЛЬ =====

# Telegram ID админа (nfark)
ADMIN_TELEGRAM_IDS = [415254917]  # nfark

def check_admin(telegram_id: int):
    """Проверка прав админа"""
    if telegram_id not in ADMIN_TELEGRAM_IDS:
        raise HTTPException(status_code=403, detail="Доступ запрещён")


@app.get("/api/admin/stats")
def get_admin_stats(telegram_id: int):
    """Общая статистика платформы"""
    check_admin(telegram_id)
    
    with Session(engine) as session:
        # Общее количество пользователей (без гостей)
        total_users = session.exec(
            select(User).where(User.username != "guest", User.first_name != "Player")
        ).all()
        
        # Общее количество игр
        total_games = session.exec(select(Game)).all()
        
        # Общее количество ставок
        total_bets = session.exec(select(Bet)).all()
        
        # Общая сумма ставок
        total_wagered = sum(b.amount for b in total_bets)
        
        # Общая сумма выплат
        total_payouts = sum(b.profit for b in total_bets if b.status == "won")
        
        # Прибыль казино
        casino_profit = total_wagered - total_payouts
        
        # Общий баланс всех пользователей
        total_balance = sum(u.balance for u in total_users)
        
        # Активные пользователи за последние 24 часа
        day_ago = datetime.utcnow().replace(hour=0, minute=0, second=0)
        active_today = len([u for u in total_users if u.last_activity and u.last_activity >= day_ago])
        
        # Общая сумма пополнений
        total_deposited_ton = sum(u.total_deposited_ton for u in total_users)
        total_deposited_stars = sum(u.total_deposited_stars for u in total_users)
        total_deposited_rct = sum(u.total_deposited for u in total_users)
        
        return {
            "total_users": len(total_users),
            "total_games": len(total_games),
            "total_bets": len(total_bets),
            "total_wagered": round(total_wagered, 2),
            "total_payouts": round(total_payouts, 2),
            "casino_profit": round(casino_profit, 2),
            "total_balance": round(total_balance, 2),
            "active_today": active_today,
            "total_deposited_ton": round(total_deposited_ton, 4),
            "total_deposited_stars": total_deposited_stars,
            "total_deposited_rct": round(total_deposited_rct, 2),
        }


@app.get("/api/admin/users")
def get_admin_users(telegram_id: int, limit: int = 100, offset: int = 0):
    """Список всех пользователей с детальной информацией"""
    check_admin(telegram_id)
    
    with Session(engine) as session:
        # Получаем всех пользователей (без гостей)
        users = session.exec(
            select(User)
            .where(User.username != "guest", User.first_name != "Player")
            .order_by(User.last_activity.desc())
            .offset(offset)
            .limit(limit)
        ).all()
        
        result = []
        for user in users:
            # Подсчёт ставок пользователя
            user_bets = session.exec(
                select(Bet).where(Bet.user_id == user.id)
            ).all()
            
            wins = len([b for b in user_bets if b.status == "won"])
            losses = len([b for b in user_bets if b.status == "lost"])
            total_wagered = sum(b.amount for b in user_bets)
            total_won = sum(b.profit for b in user_bets if b.status == "won")
            total_lost = sum(b.amount for b in user_bets if b.status == "lost")
            
            result.append({
                "id": user.id,
                "telegram_id": user.telegram_id,
                "username": user.username,
                "first_name": user.first_name,
                "last_name": user.last_name,
                "photo_url": user.photo_url,
                "balance": round(user.balance, 2),
                "total_bets": len(user_bets),
                "wins": wins,
                "losses": losses,
                "total_wagered": round(total_wagered, 2),
                "total_won": round(total_won, 2),
                "total_lost": round(total_lost, 2),
                "profit": round(total_won - total_wagered, 2),  # Прибыль/убыток пользователя
                "total_deposited": round(user.total_deposited, 2),
                "total_deposited_ton": round(user.total_deposited_ton, 4),
                "total_deposited_stars": user.total_deposited_stars,
                "created_at": user.created_at.isoformat() if user.created_at else None,
                "last_activity": user.last_activity.isoformat() if user.last_activity else None,
            })
        
        return {"users": result, "total": len(result)}


@app.get("/api/admin/user/{user_telegram_id}")
def get_admin_user_detail(telegram_id: int, user_telegram_id: int):
    """Детальная информация о конкретном пользователе"""
    check_admin(telegram_id)
    
    with Session(engine) as session:
        user = session.exec(
            select(User).where(User.telegram_id == user_telegram_id)
        ).first()
        
        if not user:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
        
        # История ставок
        bets = session.exec(
            select(Bet).where(Bet.user_id == user.id).order_by(Bet.created_at.desc()).limit(100)
        ).all()
        
        # История пополнений
        deposits = session.exec(
            select(Deposit).where(Deposit.user_id == user.id).order_by(Deposit.created_at.desc())
        ).all()
        
        bets_history = []
        for bet in bets:
            game = session.get(Game, bet.game_id)
            bets_history.append({
                "id": bet.id,
                "game_id": bet.game_id,
                "amount": bet.amount,
                "auto_cashout": bet.auto_cashout,
                "cashed_out_at": bet.cashed_out_at,
                "profit": round(bet.profit, 2),
                "status": bet.status,
                "crash_point": game.crash_point if game else None,
                "created_at": bet.created_at.isoformat() if bet.created_at else None,
            })
        
        deposits_history = []
        for dep in deposits:
            deposits_history.append({
                "id": dep.id,
                "amount_ton": dep.amount_ton,
                "amount_rub": dep.amount_rub,
                "status": dep.status,
                "tx_hash": dep.tx_hash,
                "created_at": dep.created_at.isoformat() if dep.created_at else None,
            })
        
        # Статистика
        wins = len([b for b in bets if b.status == "won"])
        losses = len([b for b in bets if b.status == "lost"])
        total_wagered = sum(b.amount for b in bets)
        total_won = sum(b.profit for b in bets if b.status == "won")
        
        return {
            "user": {
                "id": user.id,
                "telegram_id": user.telegram_id,
                "username": user.username,
                "first_name": user.first_name,
                "last_name": user.last_name,
                "photo_url": user.photo_url,
                "balance": round(user.balance, 2),
                "created_at": user.created_at.isoformat() if user.created_at else None,
                "last_activity": user.last_activity.isoformat() if user.last_activity else None,
            },
            "stats": {
                "total_bets": len(bets),
                "wins": wins,
                "losses": losses,
                "win_rate": round(wins / len(bets) * 100, 1) if bets else 0,
                "total_wagered": round(total_wagered, 2),
                "total_won": round(total_won, 2),
                "total_lost": round(total_wagered - total_won, 2),
                "net_profit": round(total_won - total_wagered, 2),
                "total_deposited": round(sum(d.amount_rub for d in deposits if d.status == "confirmed"), 2),
            },
            "bets": bets_history,
            "deposits": deposits_history,
        }


@app.get("/api/admin/games")
def get_admin_games(telegram_id: int, limit: int = 50, offset: int = 0):
    """История игр с информацией о ставках"""
    check_admin(telegram_id)
    
    with Session(engine) as session:
        games = session.exec(
            select(Game).order_by(Game.created_at.desc()).offset(offset).limit(limit)
        ).all()
        
        result = []
        for game in games:
            bets = session.exec(
                select(Bet).where(Bet.game_id == game.id)
            ).all()
            
            total_bets_amount = sum(b.amount for b in bets)
            total_payouts = sum(b.profit for b in bets if b.status == "won")
            casino_profit = total_bets_amount - total_payouts
            
            result.append({
                "id": game.id,
                "crash_point": game.crash_point,
                "status": game.status,
                "total_bets": len(bets),
                "total_bets_amount": round(total_bets_amount, 2),
                "total_payouts": round(total_payouts, 2),
                "casino_profit": round(casino_profit, 2),
                "created_at": game.created_at.isoformat() if game.created_at else None,
                "crashed_at": game.crashed_at.isoformat() if game.crashed_at else None,
            })
        
        return {"games": result, "total": len(result)}


@app.get("/api/admin/game/{game_id}")
def get_admin_game_detail(telegram_id: int, game_id: int):
    """Детальная информация о конкретной игре"""
    check_admin(telegram_id)
    
    with Session(engine) as session:
        game = session.get(Game, game_id)
        
        if not game:
            raise HTTPException(status_code=404, detail="Игра не найдена")
        
        bets = session.exec(
            select(Bet).where(Bet.game_id == game.id)
        ).all()
        
        bets_detail = []
        for bet in bets:
            user = session.get(User, bet.user_id)
            display_name = ' '.join(filter(None, [user.first_name if user else None, user.last_name if user else None])) or (user.username if user else None) or f'Player_{bet.user_id}'
            
            bets_detail.append({
                "id": bet.id,
                "user_id": bet.user_id,
                "telegram_id": user.telegram_id if user else None,
                "username": display_name,
                "amount": bet.amount,
                "auto_cashout": bet.auto_cashout,
                "cashed_out_at": bet.cashed_out_at,
                "profit": round(bet.profit, 2),
                "status": bet.status,
                "created_at": bet.created_at.isoformat() if bet.created_at else None,
            })
        
        return {
            "game": {
                "id": game.id,
                "crash_point": game.crash_point,
                "status": game.status,
                "created_at": game.created_at.isoformat() if game.created_at else None,
                "crashed_at": game.crashed_at.isoformat() if game.crashed_at else None,
            },
            "bets": bets_detail,
            "stats": {
                "total_bets": len(bets),
                "total_amount": round(sum(b.amount for b in bets), 2),
                "total_payouts": round(sum(b.profit for b in bets if b.status == "won"), 2),
                "winners": len([b for b in bets if b.status == "won"]),
                "losers": len([b for b in bets if b.status == "lost"]),
            }
        }


@app.post("/api/admin/user/{user_telegram_id}/balance")
def admin_update_balance(telegram_id: int, user_telegram_id: int, amount: float = Body(..., embed=True)):
    """Изменить баланс пользователя (админ)"""
    check_admin(telegram_id)
    
    with Session(engine) as session:
        user = session.exec(
            select(User).where(User.telegram_id == user_telegram_id)
        ).first()
        
        if not user:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
        
        old_balance = user.balance
        user.balance = amount
        session.add(user)
        session.commit()
        
        return {
            "success": True,
            "old_balance": round(old_balance, 2),
            "new_balance": round(amount, 2),
        }


# ===== АДМИН: ВЫВОДЫ =====

@app.get("/api/admin/withdrawals")
def get_admin_withdrawals(telegram_id: int, status: Optional[str] = None, limit: int = 100):
    """Список заявок на вывод (админ)"""
    check_admin(telegram_id)
    
    with Session(engine) as session:
        query = select(Withdrawal).order_by(Withdrawal.created_at.desc()).limit(limit)
        
        if status:
            query = select(Withdrawal).where(Withdrawal.status == status).order_by(Withdrawal.created_at.desc()).limit(limit)
        
        withdrawals = session.exec(query).all()
        
        result = []
        for w in withdrawals:
            user = session.exec(select(User).where(User.telegram_id == w.telegram_id)).first()
            
            # Получаем статистику игр пользователя
            user_bets = []
            if user:
                user_bets = session.exec(
                    select(Bet).where(Bet.user_id == user.id).order_by(Bet.created_at.desc()).limit(20)
                ).all()
            
            # Считаем выигрыши/проигрыши за последние 20 ставок
            recent_wins = sum(1 for b in user_bets if b.status == 'won')
            recent_losses = sum(1 for b in user_bets if b.status == 'lost')
            recent_profit = sum((b.profit or 0) for b in user_bets if b.status in ['won', 'lost'])
            
            result.append({
                "id": w.id,
                "telegram_id": w.telegram_id,
                "username": user.username if user else None,
                "first_name": user.first_name if user else None,
                "wallet_address": w.wallet_address,
                "amount_rct": w.amount_rct,
                "amount_ton": w.amount_ton,
                "status": w.status,
                "admin_comment": w.admin_comment,
                "tx_hash": w.tx_hash,
                "created_at": w.created_at.isoformat(),
                "processed_at": w.processed_at.isoformat() if w.processed_at else None,
                # Добавляем информацию о пользователе
                "user_balance": user.balance if user else 0,
                "user_total_bets": user.total_bets if user else 0,
                "user_total_wins": user.total_wins if user else 0,
                "user_total_losses": user.total_losses if user else 0,
                "user_total_wagered": user.total_wagered if user else 0,
                "user_total_won_amount": user.total_won_amount if user else 0,
                "user_total_deposited": user.total_deposited if user else 0,
                "user_total_deposited_ton": user.total_deposited_ton if user else 0,
                "user_created_at": user.created_at.isoformat() if user else None,
                # Последние 20 раундов
                "recent_wins": recent_wins,
                "recent_losses": recent_losses,
                "recent_profit": recent_profit,
            })
        
        # Счётчики по статусам
        pending_count = session.exec(select(Withdrawal).where(Withdrawal.status == "pending")).all()
        
        return {
            "withdrawals": result,
            "pending_count": len(pending_count),
        }


@app.post("/api/admin/withdrawal/{withdrawal_id}/approve")
def admin_approve_withdrawal(telegram_id: int, withdrawal_id: int, tx_hash: Optional[str] = None):
    """Одобрить заявку на вывод (админ)"""
    check_admin(telegram_id)
    
    with Session(engine) as session:
        withdrawal = session.get(Withdrawal, withdrawal_id)
        
        if not withdrawal:
            raise HTTPException(status_code=404, detail="Заявка не найдена")
        
        if withdrawal.status != "pending":
            raise HTTPException(status_code=400, detail=f"Заявка уже обработана: {withdrawal.status}")
        
        withdrawal.status = "completed"
        withdrawal.tx_hash = tx_hash
        withdrawal.processed_at = datetime.utcnow()
        
        session.add(withdrawal)
        session.commit()
        
        return {"success": True, "message": "Заявка одобрена"}


@app.post("/api/admin/withdrawal/{withdrawal_id}/reject")
def admin_reject_withdrawal(telegram_id: int, withdrawal_id: int, comment: Optional[str] = None):
    """Отклонить заявку на вывод и вернуть баланс (админ)"""
    check_admin(telegram_id)
    
    with Session(engine) as session:
        withdrawal = session.get(Withdrawal, withdrawal_id)
        
        if not withdrawal:
            raise HTTPException(status_code=404, detail="Заявка не найдена")
        
        if withdrawal.status != "pending":
            raise HTTPException(status_code=400, detail=f"Заявка уже обработана: {withdrawal.status}")
        
        # Возвращаем баланс пользователю
        user = session.exec(select(User).where(User.telegram_id == withdrawal.telegram_id)).first()
        if user:
            user.balance += withdrawal.amount_rct
            session.add(user)
        
        withdrawal.status = "rejected"
        withdrawal.admin_comment = comment
        withdrawal.processed_at = datetime.utcnow()
        
        session.add(withdrawal)
        session.commit()
        
        return {"success": True, "message": "Заявка отклонена, баланс возвращён"}