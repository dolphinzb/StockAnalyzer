<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import KlineChartDialog from '../components/KlineChartDialog.vue';
import RefreshButton from '../components/RefreshButton.vue';
import StockEditor from '../components/StockEditor.vue';
import StockList from '../components/StockList.vue';
import { useToast } from '../composables/useToast';
import { useWatchlistStore } from '../stores/watchlist';

defineOptions({
  name: 'WatchlistView'
});

const store = useWatchlistStore();
const { showToast } = useToast();
const showEditor = ref(false);
const editingStock = ref<number | null>(null);

const sortedStocks = computed(() => store.sortedStocks);
const lastRefreshTime = computed(() => store.lastRefreshTime);
const isRefreshing = computed(() => store.isRefreshing);

onMounted(async () => {
  await store.fetchStocks();
});

function handleAddStock() {
  editingStock.value = null;
  showEditor.value = true;
}

function handleEditStock(stockId: number) {
  editingStock.value = stockId;
  showEditor.value = true;
}

function handleCloseEditor() {
  showEditor.value = false;
  editingStock.value = null;
}

async function handleSaveStock(data: { stockCode: string; stockName: string; buyThreshold: number; sellThreshold: number }) {
  try {
    if (editingStock.value !== null) {
      await store.updateStock(editingStock.value, {
        buyThreshold: data.buyThreshold,
        sellThreshold: data.sellThreshold,
      });
    } else {
      await store.addStock(data);
    }
    handleCloseEditor();
  } catch (error) {
    console.error('Failed to save stock:', error);
    throw error;
  }
}

async function handleDeleteStock(stockId: number) {
  if (confirm('确定要删除这只股票吗？')) {
    await store.deleteStock(stockId);
  }
}

function handleToggleMonitor(stockId: number, enabled: boolean) {
  store.updateStock(stockId, { monitorEnabled: enabled });
}

/** 保存拖拽后的自选股顺序，失败时提示（store 内部已回滚） */
async function handleReorderStocks(orderedIds: number[]) {
  try {
    await store.reorderStocks(orderedIds);
  } catch (error) {
    console.error('Failed to save stock order:', error);
    showToast('顺序保存失败，已恢复原顺序', 'error', 3000);
  }
}

/** 处理股票名称点击，打开K线弹窗 */
function handleShowKlineChart(stockCode: string, stockName: string) {
  store.openKlineChart(stockCode, stockName);
}

/** 处理K线弹窗关闭 */
function handleCloseKlineChart() {
  store.closeKlineChart();
}
</script>

<template>
  <div class="page watchlist-view">
    <header class="page-header">
      <h2 class="page-title">自选股</h2>
      <div class="header-actions">
        <span v-if="lastRefreshTime" class="last-refresh">
          最后刷新: {{ new Date(lastRefreshTime).toLocaleString() }}
        </span>
        <RefreshButton @refresh="store.refreshPrices" :loading="isRefreshing" />
        <button class="btn btn-primary" @click="handleAddStock">添加股票</button>
      </div>
    </header>

    <StockList
      :stocks="sortedStocks"
      :reordering="store.isReordering"
      @reorder="handleReorderStocks"
      @edit="handleEditStock"
      @delete="handleDeleteStock"
      @toggle-monitor="handleToggleMonitor"
      @show-kline-chart="handleShowKlineChart"
    />

    <StockEditor
      v-if="showEditor"
      :stock-id="editingStock"
      :stock="editingStock !== null ? (sortedStocks.find(s => s.id === editingStock) ?? null) : null"
      @save="handleSaveStock"
      @close="handleCloseEditor"
    />

    <KlineChartDialog
      v-model="store.klineChartDialog.visible"
      :stock-code="store.klineChartDialog.stockCode"
      :stock-name="store.klineChartDialog.stockName"
      @update:model-value="handleCloseKlineChart"
    />

    <div v-if="sortedStocks.length === 0 && !store.isLoading" class="empty-state">
      <p>暂无自选股</p>
      <button class="btn btn-primary" @click="handleAddStock">添加第一只股票</button>
    </div>
  </div>
</template>

<style scoped lang="scss">
// 页面骨架、按钮与空状态由全局基础类提供
.header-actions {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}

.last-refresh {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.empty-state p {
  font-size: var(--font-size-md);
}
</style>
