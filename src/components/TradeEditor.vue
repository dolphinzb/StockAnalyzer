<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import Modal from './Modal.vue';
import type { MarketDataAPI, PositionAPI, SecuritiesDirectoryItem } from '../../shared/types';
import { buildTradeSecuritySearchQuery, pickSecurityCandidate } from '../utils/tradeStockSearch';

// 股票代码直接检索本地证券名录（market_data.db 的 securities 表），不再调用远端行情接口
declare global {
  interface Window {
    positionApi: PositionAPI;
    marketDataAPI?: MarketDataAPI;
  }
}

interface TradeRecord {
  id?: number;
  stockCode: string;
  stockName: string;
  tradeType: 'BUY' | 'SELL' | 'DIVIDEND';
  tradeDate: string;
  tradePrice: number;
  tradeCount: number;
  holdingPrice?: number;
}

const props = defineProps<{
  record?: TradeRecord;
}>();

const emit = defineEmits<{
  save: [data: TradeRecord & { id?: number }];
  close: [];
}>();

const stockCode = ref('');
const stockName = ref('');
const tradeType = ref<'BUY' | 'SELL' | 'DIVIDEND'>('BUY');
const tradeDate = ref(new Date().toISOString().split('T')[0]);
const tradePrice = ref<number | string>('');
const tradeCount = ref<number | string>('');
/** 持仓成本：仅编辑态可写，新增时由服务端计算 */
const holdingPrice = ref<number | string>('');
const errorMessage = ref('');
const candidates = ref<SecuritiesDirectoryItem[]>([]);
const showCandidates = ref(false);
const isSearching = ref(false);

/** 输入去抖：避免逐键发起名录查询 */
const SEARCH_DEBOUNCE_MS = 250;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;
/** 当前候选列表对应的关键字，失焦回填时复用同一批结果 */
let searchedKeyword = '';

watch(() => props.record, (record) => {
  if (record) {
    stockCode.value = record.stockCode;
    stockName.value = record.stockName;
    tradeType.value = record.tradeType;
    tradeDate.value = record.tradeDate.split('T')[0];
    tradePrice.value = record.tradePrice;
    tradeCount.value = record.tradeCount;
    holdingPrice.value = record.holdingPrice ?? '';
  }
}, { immediate: true });

/** 交易类型的中文标签（编辑态只读展示） */
const TRADE_TYPE_LABELS: Record<'BUY' | 'SELL' | 'DIVIDEND', string> = {
  BUY: '买入',
  SELL: '卖出',
  DIVIDEND: '股息',
};

/** 本地证券名录检索：关键字按代码或名称包含匹配（含退市证券） */
async function querySecurities(keyword: string): Promise<SecuritiesDirectoryItem[]> {
  const api = window.marketDataAPI;
  if (!api) {
    return [];
  }
  const page = await api.listSecurities(buildTradeSecuritySearchQuery(keyword));
  return page.items;
}

function resetCandidates() {
  candidates.value = [];
  showCandidates.value = false;
  searchedKeyword = '';
}

function cancelPendingSearch() {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function scheduleSearch(keyword: string) {
  cancelPendingSearch();
  if (!keyword) {
    resetCandidates();
    return;
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void runSearch(keyword);
  }, SEARCH_DEBOUNCE_MS);
}

async function runSearch(keyword: string) {
  const seq = ++searchSeq;
  isSearching.value = true;
  try {
    const items = await querySecurities(keyword);
    if (seq !== searchSeq) {
      return;
    }
    candidates.value = items;
    searchedKeyword = keyword;
    showCandidates.value = items.length > 0;
  } catch (error) {
    if (seq !== searchSeq) {
      return;
    }
    console.error('Failed to search securities:', error);
    resetCandidates();
  } finally {
    if (seq === searchSeq) {
      isSearching.value = false;
    }
  }
}

function handleStockCodeInput(event: Event) {
  if (props.record) {
    return;
  }
  scheduleSearch((event.target as HTMLInputElement).value.trim());
}

function handleStockCodeFocus() {
  if (!props.record && candidates.value.length > 0) {
    showCandidates.value = true;
  }
}

/** 选中候选后回填代码与名称 */
function selectCandidate(item: SecuritiesDirectoryItem) {
  stockCode.value = item.code;
  stockName.value = item.name;
  resetCandidates();
}

/** 失焦/回车回填：精确命中只补名称，名称关键字唯一命中才补全代码，多候选不改写 */
async function resolveStockName() {
  const keyword = stockCode.value.trim();
  if (!keyword || props.record) {
    return;
  }

  const seq = ++searchSeq;
  isSearching.value = true;
  try {
    const items = searchedKeyword === keyword ? candidates.value : await querySecurities(keyword);
    if (seq !== searchSeq) {
      return;
    }
    const picked = pickSecurityCandidate(items, keyword);
    if (!picked) {
      return;
    }
    if (picked.code !== keyword) {
      stockCode.value = picked.code;
    }
    stockName.value = picked.name;
  } catch (error) {
    console.error('Failed to resolve stock name:', error);
  } finally {
    if (seq === searchSeq) {
      isSearching.value = false;
      resetCandidates();
    }
  }
}

async function handleStockCodeBlur() {
  // 候选点击走 mousedown.prevent，正常失焦时收起列表并回填名称
  cancelPendingSearch();
  showCandidates.value = false;
  await resolveStockName();
}

async function handleStockCodeEnter(event: KeyboardEvent) {
  if (event.key !== 'Enter') {
    return;
  }
  event.preventDefault();
  if (showCandidates.value) {
    const picked = pickSecurityCandidate(candidates.value, stockCode.value.trim());
    if (picked) {
      selectCandidate(picked);
      return;
    }
  }
  await handleStockCodeBlur();
}

onBeforeUnmount(() => {
  cancelPendingSearch();
});

/**
 * 验证价格输入，确保最多4位小数
 */
function validatePriceInput(event: Event) {
  const input = event.target as HTMLInputElement;
  const value = input.value;
  
  // 允许空值、数字和小数点
  if (value === '' || value === '.') {
    return;
  }
  
  // 验证格式：必须是有效的数字，且最多4位小数
  const regex = /^\d*\.?\d{0,4}$/;
  if (!regex.test(value)) {
    // 如果不符合格式，恢复到上一个有效值
    input.value = String(tradePrice.value);
    return;
  }
  
  // 更新对应的响应式变量
  if (input.id === 'tradePrice') {
    tradePrice.value = value;
  }
}

function validateForm(): boolean {
  if (!stockCode.value.trim()) {
    errorMessage.value = '请输入股票代码';
    return false;
  }
  if (!stockName.value.trim()) {
    errorMessage.value = '请输入股票名称';
    return false;
  }
  const price = Number(tradePrice.value);
  if (isNaN(price) || price <= 0) {
    errorMessage.value = '请输入有效的交易价格';
    return false;
  }
  const count = Number(tradeCount.value);
  if (tradeType.value === 'BUY' && (isNaN(count) || count <= 0)) {
    errorMessage.value = '请输入有效的交易数量';
    return false;
  }
  if (tradeType.value === 'SELL' && (isNaN(count) || count >= 0)) {
    errorMessage.value = '卖出数量请输入负数';
    return false;
  }
  if (tradeType.value === 'DIVIDEND' && (isNaN(count) || count !== 0)) {
    errorMessage.value = '股息类型数量请输入0';
    return false;
  }
  if (props.record) {
    const cost = Number(holdingPrice.value);
    if (holdingPrice.value === '' || isNaN(cost) || cost <= 0) {
      errorMessage.value = '请输入有效的持仓成本';
      return false;
    }
  }
  if (!tradeDate.value) {
    errorMessage.value = '请选择交易日期';
    return false;
  }
  return true;
}

async function handleSubmit() {
  errorMessage.value = '';
  if (!validateForm()) {
    return;
  }
  try {
    const payload: TradeRecord & { id?: number } = {
      id: props.record?.id,
      stockCode: stockCode.value.trim(),
      stockName: stockName.value.trim(),
      tradeType: tradeType.value,
      tradeDate: tradeDate.value,
      tradePrice: Number(tradePrice.value),
      tradeCount: Number(tradeCount.value),
    };
    // 只有编辑态才提交持仓成本，新增由服务端计算
    if (props.record) {
      payload.holdingPrice = Number(holdingPrice.value);
    }
    emit('save', payload);
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '保存失败';
  }
}

function handleClose() {
  emit('close');
}
</script>

<template>
  <Modal
    :model-value="true"
    :title="record ? '编辑交易记录' : '新增交易记录'"
    width="400px"
    :close-on-overlay-click="false"
    @update:model-value="handleClose"
  >
    <form class="editor-form" @submit.prevent="handleSubmit">
      <div class="form-item">
        <label class="form-label" for="stockCode">股票代码</label>
        <span v-if="record" class="readonly-value">{{ record.stockCode }}</span>
        <div v-else class="code-field">
          <input
            id="stockCode"
            v-model="stockCode"
            class="input"
            type="text"
            placeholder="如: 600519 / 茅台"
            autocomplete="off"
            @input="handleStockCodeInput"
            @focus="handleStockCodeFocus"
            @blur="handleStockCodeBlur"
            @keydown="handleStockCodeEnter"
          />
          <span v-if="isSearching" class="loading-indicator">...</span>
          <div v-if="showCandidates && candidates.length" class="candidate-list">
            <button
              v-for="item in candidates"
              :key="item.code"
              type="button"
              class="candidate-item"
              @mousedown.prevent="selectCandidate(item)"
            >
              <span class="candidate-code">{{ item.code }}</span>
              <span class="candidate-name">{{ item.name }}</span>
              <span class="candidate-meta" :class="{ 'is-delisted': !item.isActive }">
                {{ item.exchange }}{{ item.isActive ? '' : ' · 退市' }}
              </span>
            </button>
          </div>
        </div>
        <span v-if="!record" class="helper-text">输入代码或名称，从本地证券名录中选择</span>
      </div>

      <div class="form-item">
        <label class="form-label" for="stockName">股票名称</label>
        <span v-if="record" class="readonly-value">{{ record.stockName }}</span>
        <input
          v-else
          id="stockName"
          v-model="stockName"
          class="input"
          type="text"
          placeholder="如: 贵州茅台"
        />
      </div>

      <div class="form-item">
        <label class="form-label" for="tradeType">交易类型</label>
        <span v-if="record" class="readonly-value">{{ TRADE_TYPE_LABELS[record.tradeType] }}</span>
        <select v-else id="tradeType" v-model="tradeType" class="select">
          <option value="BUY">买入</option>
          <option value="SELL">卖出</option>
          <option value="DIVIDEND">股息</option>
        </select>
      </div>

      <div class="form-item">
        <label class="form-label" for="tradeDate">交易日期</label>
        <span v-if="record" class="readonly-value">{{ record.tradeDate.split('T')[0] }}</span>
        <input v-else id="tradeDate" v-model="tradeDate" class="input" type="date" />
      </div>

      <div class="form-item">
        <label class="form-label" for="tradePrice">交易价格</label>
        <input
          id="tradePrice"
          v-model="tradePrice"
          class="input"
          type="text"
          inputmode="decimal"
          placeholder="如: 1800.0000"
          @input="validatePriceInput"
        />
      </div>

      <div class="form-item">
        <label class="form-label" for="tradeCount">交易数量</label>
        <input
          id="tradeCount"
          v-model="tradeCount"
          class="input"
          type="number"
          step="1"
          placeholder="如: 100"
        />
        <span v-if="tradeType === 'DIVIDEND'" class="helper-text">股息类型数量请输入0</span>
      </div>

      <div v-if="record" class="form-item">
        <label class="form-label" for="holdingPrice">持仓成本</label>
        <input
          id="holdingPrice"
          v-model="holdingPrice"
          class="input"
          type="text"
          inputmode="decimal"
          placeholder="如: 5.5200"
        />
        <span class="helper-text">手工修改后，该记录及其之后的持仓成本按新值递推</span>
      </div>

      <div v-if="errorMessage" class="error-message">
        {{ errorMessage }}
      </div>
    </form>

    <template #footer>
      <button type="button" class="btn btn-secondary" @click="handleClose">取消</button>
      <button type="button" class="btn btn-primary" @click="handleSubmit">保存</button>
    </template>
  </Modal>
</template>

<style scoped lang="scss">
// 弹窗容器、标题栏、按钮、表单控件均由 Modal 与全局基础类提供
.editor-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

// 编辑态只读字段：视觉上与禁用输入框一致
.readonly-value {
  display: flex;
  align-items: center;
  min-height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border-color-light);
  border-radius: var(--radius-md);
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.code-field {
  position: relative;
  display: flex;
  align-items: center;

  .input {
    flex: 1;
  }

  .loading-indicator {
    position: absolute;
    right: var(--space-2);
    font-size: var(--font-size-sm);
    color: var(--text-secondary);
    animation: pulse 1.5s ease-in-out infinite;
  }
}

.candidate-list {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 20;
  width: 100%;
  max-height: 14rem;
  overflow-y: auto;
  background: var(--bg-primary);
  border: 1px solid var(--border-color-strong);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
}

.candidate-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  height: auto;
  padding: var(--space-2) var(--space-3);
  border: none;
  border-bottom: 1px solid var(--border-color-light);
  background: transparent;
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  text-align: left;
  cursor: pointer;

  &:last-child {
    border-bottom: none;
  }

  &:hover {
    background-color: var(--bg-tertiary);
  }
}

.candidate-code {
  flex-shrink: 0;
  font-family: monospace;
  color: var(--text-secondary);
}

.candidate-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.candidate-meta {
  flex-shrink: 0;
  margin-left: auto;
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);

  &.is-delisted {
    color: var(--color-warning, var(--color-danger));
  }
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }

  50% {
    opacity: 0.5;
  }
}

.helper-text {
  font-size: var(--font-size-xs);
  color: var(--text-tertiary);
}

.error-message {
  padding: var(--space-2);
  font-size: var(--font-size-sm);
  color: var(--color-danger);
  background-color: var(--bg-danger-subtle);
  border: 1px solid var(--color-danger);
  border-radius: var(--radius-sm);
}
</style>