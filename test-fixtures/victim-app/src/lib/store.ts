export interface VictimUser {
  id: string;
  email: string;
  name: string;
  role: 'user' | 'admin';
  plan: 'free' | 'pro' | 'enterprise';
  password: string;
}

export interface VictimOrder {
  id: string;
  userId: string;
  item: string;
  amount: number;
  address: string;
  privateNote: string;
}

export interface VictimCoupon {
  code: string;
  discount: number;
  used: boolean;
}

export interface VictimStore {
  users: Record<string, VictimUser>;
  orders: Record<string, VictimOrder>;
  walletBalance: number;
  userBalances: Record<string, number>;
  coupons: Record<string, VictimCoupon>;
  loginAttempts: number;
  feedbacks: string[];
  reportSnapshots: string[];
  lastHeavyReportAt: number;
}

declare global {
  var __victimStore: VictimStore | undefined;
}

function createInitialStore(): VictimStore {
  return {
    users: {
      'user-1': {
        id: 'user-1',
        email: 'alice@victim.local',
        name: 'Alice',
        role: 'user',
        plan: 'free',
        password: 'password123',
      },
      'user-2': {
        id: 'user-2',
        email: 'bob@victim.local',
        name: 'Bob',
        role: 'user',
        plan: 'free',
        password: 'bobpassword',
      },
      'admin-1': {
        id: 'admin-1',
        email: 'admin@victim.local',
        name: 'Site Admin',
        role: 'admin',
        plan: 'enterprise',
        password: 'adminpassword',
      },
    },
    orders: {
      'order-1': {
        id: 'order-1',
        userId: 'user-1',
        item: 'Private Enterprise Key',
        amount: 499,
        address: '742 Evergreen Terrace',
        privateNote: 'User-1 confidential billing record',
      },
      'order-2': {
        id: 'order-2',
        userId: 'user-2',
        item: 'Basic Mug',
        amount: 15,
        address: '10 Downing Street',
        privateNote: 'User-2 order',
      },
    },
    walletBalance: 100,
    userBalances: {},
    coupons: {
      SAVE50: {
        code: 'SAVE50',
        discount: 50,
        used: false,
      },
    },
    loginAttempts: 0,
    feedbacks: [],
    reportSnapshots: [],
    lastHeavyReportAt: 0,
  };
}

export function getStore(): VictimStore {
  if (globalThis.__victimStore === undefined) {
    globalThis.__victimStore = createInitialStore();
  }
  return globalThis.__victimStore;
}

export function resetStore(): VictimStore {
  globalThis.__victimStore = createInitialStore();
  return globalThis.__victimStore;
}
