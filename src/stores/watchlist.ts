import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { applyOrder } from '../utils/stockOrder';
import type { AddStockInput, Alert, IndexData, IndexDataState, PriceUpdate, UpdateStockInput, WatchlistStock } from '../types';

export const useWatchlistStore = defineStore('watchlist', () => {
  const stocks = ref<WatchlistStock[]>([]);
  const lastRefreshTime = ref<string | null>(null);
  const isLoading = ref(false);
  const isRefreshing = ref(false);
  const alerts = ref<Alert[]>([]);
  const priceMap = ref<Map<string, PriceUpdate>>(new Map());

  // K线弹窗状态
  const klineChartDialog = ref<{
    visible: boolean;
    stockCode: string;
    stockName: string;
  }>({
    visible: false,
    stockCode: '',
    stockName: '',
  });

  // 指数数据状态
  const indexDataState = ref<IndexDataState>({
    indices: [],
    status: 'normal',
    errorMessage: null,
    isLoading: false,
  });

  const enabledStocks = computed(() =>
    stocks.value.filter(s => s.monitorEnabled)
  );

  // 顺序保存进行中（期间禁用拖拽，避免交叉覆盖）
  const isReordering = ref(false);

  /**
   * 展示用自选股列表
   * 顺序完全由后端 sort_order 决定，此处直接透传，不再做二次排序
   */
  const sortedStocks = computed(() => stocks.value);

  function getCurrentPrice(stockCode: string): number | null {
    return priceMap.value.get(stockCode)?.price ?? null;
  }

  function getStockPrice(stockCode: string): PriceUpdate | null {
    return priceMap.value.get(stockCode) ?? null;
  }

  async function fetchStocks(): Promise<void> {
    isLoading.value = true;
    try {
      stocks.value = await window.stockWatcherAPI.getWatchlist();
    } catch (error) {
      console.error('Failed to fetch watchlist:', error);
      throw error;
    } finally {
      isLoading.value = false;
    }
  }

  async function addStock(input: AddStockInput): Promise<WatchlistStock> {
    const newStock = await window.stockWatcherAPI.addStock(input);
    await fetchStocks();
    return newStock;
  }

  async function updateStock(id: number, updates: UpdateStockInput): Promise<WatchlistStock> {
    const updated = await window.stockWatcherAPI.updateStock(id, updates);
    const index = stocks.value.findIndex(s => s.id === id);
    if (index !== -1) {
      stocks.value[index] = updated;
    }
    return updated;
  }

  async function deleteStock(id: number): Promise<void> {
    await window.stockWatcherAPI.deleteStock(id);
    stocks.value = stocks.value.filter(s => s.id !== id);
  }

  /**
   * 保存自选股排序
   * 先乐观更新本地顺序（界面即时生效），再提交主进程；失败时回滚并抛出，由调用方提示
   * @param orderedIds 完整的有序自选股 id 列表
   */
  async function reorderStocks(orderedIds: number[]): Promise<void> {
    const previous = stocks.value.slice();
    stocks.value = applyOrder(stocks.value, orderedIds);
    isReordering.value = true;
    try {
      stocks.value = await window.stockWatcherAPI.reorderWatchlist(orderedIds);
    } catch (error) {
      try {
        await fetchStocks();
      } catch {
        stocks.value = previous;
      }
      throw error;
    } finally {
      isReordering.value = false;
    }
  }

  async function refreshPrices(): Promise<void> {
    isRefreshing.value = true;
    try {
      const updates = await window.stockWatcherAPI.refreshPrices();
      if (updates.length > 0) {
        handlePriceUpdate(updates);
      }
    } catch (error) {
      console.error('刷新价格失败，保留已有价格', error);
    } finally {
      isRefreshing.value = false;
    }
  }

  /**
   * 打开K线弹窗
   * @param stockCode 股票代码
   * @param stockName 股票名称
   */
  function openKlineChart(stockCode: string, stockName: string): void {
    klineChartDialog.value = {
      visible: true,
      stockCode,
      stockName,
    };
  }

  /**
   * 关闭K线弹窗
   */
  function closeKlineChart(): void {
    klineChartDialog.value = {
      visible: false,
      stockCode: '',
      stockName: '',
    };
  }

  function handlePriceUpdate(prices: PriceUpdate[]): void {
    prices.forEach(update => {
      priceMap.value.set(update.stockCode, update);
    });
    priceMap.value = new Map(priceMap.value);
  }

  function handleAlert(alert: Alert): void {
    alerts.value.unshift(alert);
    if (alerts.value.length > 50) {
      alerts.value = alerts.value.slice(0, 50);
    }
  }

  function handleRefreshTimeUpdate(time: string): void {
    lastRefreshTime.value = time;
  }

  function handleIndexUpdate(data: { indices: IndexData[]; status: 'normal' | 'error'; errorMessage?: string | null; timestamp: string }): void {
    indexDataState.value = {
      indices: data.indices,
      status: data.status,
      errorMessage: data.errorMessage ?? null,
      isLoading: false,
    };
  }

  function setupEventListeners(): () => void {
    const unsubPrice = window.stockWatcherAPI.onPriceUpdate(handlePriceUpdate);
    const unsubAlert = window.stockWatcherAPI.onAlert(handleAlert);
    const unsubTime = window.stockWatcherAPI.onRefreshTimeUpdate(handleRefreshTimeUpdate);
    const unsubIndex = window.stockWatcherAPI.onIndexUpdate(handleIndexUpdate);

    return () => {
      unsubPrice();
      unsubAlert();
      unsubTime();
      unsubIndex();
    };
  }

  return {
    stocks,
    lastRefreshTime,
    isLoading,
    isRefreshing,
    alerts,
    priceMap,
    indexDataState,
    enabledStocks,
    isReordering,
    sortedStocks,
    klineChartDialog,
    getCurrentPrice,
    getStockPrice,
    fetchStocks,
    addStock,
    updateStock,
    deleteStock,
    reorderStocks,
    refreshPrices,
    openKlineChart,
    closeKlineChart,
    handlePriceUpdate,
    handleAlert,
    handleRefreshTimeUpdate,
    handleIndexUpdate,
    setupEventListeners,
  };
});
