<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useToast } from '../../composables/useToast';
import type { CalculateOpenInput, OpenResult } from '../../types';

defineOptions({
  name: 'GridOpenTab'
});

const { showToast } = useToast();

const openForm = reactive({
  totalAmount: '',
  openPrice: ''
});

const openResult = ref<OpenResult | null>(null);

const calculateOpen = async () => {
  if (!openForm.totalAmount || !openForm.openPrice) {
    showToast('请填写所有字段', 'info');
    return;
  }

  try {
    const params: CalculateOpenInput = {
      totalAmount: parseFloat(openForm.totalAmount),
      openPrice: parseFloat(openForm.openPrice)
    };

    const data = await window.gridAPI.calculateOpen(params);
    openResult.value = data;
    showToast('计算成功', 'success');
  } catch (error) {
    console.error('计算错误:', error);
    showToast('计算失败', 'error');
  }
};

const resetOpen = () => {
  openForm.totalAmount = '';
  openForm.openPrice = '';
  openResult.value = null;
};
</script>

<template>
  <div class="grid-open-tab">
    <div class="card">
      <div class="card-header">
        <span>网格交易开仓计算</span>
      </div>
      <div class="form-row">
        <div class="form-item">
          <label class="form-label">总金额</label>
          <input class="input"
            v-model="openForm.totalAmount"
            type="number"
            placeholder="请输入总金额"
          />
        </div>
        <div class="form-item">
          <label class="form-label">开仓股价</label>
          <input class="input"
            v-model="openForm.openPrice"
            type="number"
            step="0.01"
            placeholder="请输入开仓股价"
          />
        </div>
        <div class="form-item form-item-buttons">
          <button class="btn btn-primary" @click="calculateOpen">计算</button>
          <button class="btn btn-secondary" @click="resetOpen">重置</button>
        </div>
      </div>
    </div>

    <div v-if="openResult" class="card result-card">
      <div class="card-header">
        <span>开仓计算结果</span>
      </div>

      <div class="metrics-row">
        <div class="metric-card">
          <div class="metric-title">总资金</div>
          <div class="metric-value">¥{{ parseFloat(openForm.totalAmount).toFixed(2) }}</div>
          <div class="metric-detail">用于网格交易</div>
        </div>
        <div class="metric-card">
          <div class="metric-title">开仓金额</div>
          <div class="metric-value">¥{{ openResult.openAmount.toFixed(2) }}</div>
          <div class="metric-detail">占比: 50%</div>
        </div>
        <div class="metric-card adjust-buy">
          <div class="metric-title">建议买入数量</div>
          <div class="metric-value">{{ openResult.buyCount }} 股</div>
          <div class="metric-detail">手数: {{ openResult.buyCount / 100 }} 手</div>
        </div>
      </div>

      <div class="descriptions">
        <div class="desc-item">
          <span class="desc-label">开仓价格</span>
          <span class="desc-value">¥{{ parseFloat(openForm.openPrice).toFixed(2) }}</span>
        </div>
        <div class="desc-item">
          <span class="desc-label">预计花费</span>
          <span class="desc-value">¥{{ (openResult.buyCount * parseFloat(openForm.openPrice)).toFixed(2) }}</span>
        </div>
        <div class="desc-item">
          <span class="desc-label">剩余资金</span>
          <span class="desc-value">¥{{ (parseFloat(openForm.totalAmount) - openResult.openAmount).toFixed(2) }}</span>
        </div>
        <div class="desc-item">
          <span class="desc-label">资金占比</span>
          <span class="desc-value">50% / 50%</span>
        </div>
      </div>

      <div class="alert alert-info">
        <div class="alert-title">开仓操作建议</div>
        <div class="alert-content">
          <div>• 建议买入: {{ openResult.buyCount }} 股 ({{ openResult.buyCount / 100 }} 手)</div>
          <div>• 预计花费: ¥{{ (openResult.buyCount * parseFloat(openForm.openPrice)).toFixed(2) }}</div>
          <div>• 持仓金额: ¥{{ openResult.openAmount.toFixed(2) }} (占总资金50%)</div>
          <div>• 可用资金: ¥{{ (parseFloat(openForm.totalAmount) - openResult.openAmount).toFixed(2) }} (占总资金50%)</div>
          <div>• 持仓成本: ¥{{ parseFloat(openForm.openPrice).toFixed(2) }}/股</div>
        </div>
      </div>

      <div class="strategy-card">
        <div class="strategy-title">开仓策略说明</div>
        <div class="strategy-content">
          <p>📊 <strong>开仓原则：</strong>首次开仓使用总资金的50%建仓</p>
          <p>📈 <strong>资金分配：</strong>保持50%持仓，50%现金的平衡状态</p>
          <p>💡 <strong>操作建议：</strong></p>
          <ul>
            <li>首次建仓按计算数量买入</li>
            <li>保留50%资金用于后续加仓</li>
            <li>股价下跌时可继续买入降低成本</li>
            <li>股价上涨时可卖出部分锁定利润</li>
            <li>买入数量为100股的整数倍</li>
          </ul>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
// 页面骨架、卡片、按钮、表单控件均由全局基础类提供，此处只保留该页特有布局
.grid-open-tab {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.form-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-4);
  margin-bottom: var(--space-4);

  &:last-child {
    margin-bottom: 0;
  }
}

// 表单控件最小宽度，避免窄屏下挤压
.form-item {
  > .input,
  > .select {
    min-width: 9.375rem; // 150px
  }
}

.form-item-buttons {
  flex-direction: row;
  align-items: flex-end;
  gap: var(--space-2);
}

.result-card {
  animation: fadeIn 0.3s ease;
}

@keyframes fadeIn {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.metrics-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: var(--space-4);
  margin-bottom: var(--space-4);
}

.metric-card {
  padding: var(--space-4);
  text-align: center;
  background: var(--bg-secondary);
  border-radius: var(--radius-md);

  &.adjust-buy {
    background: var(--bg-danger-subtle);
    border: 1px solid var(--color-danger);
  }

  &.adjust-sell {
    background: var(--bg-success-subtle);
    border: 1px solid var(--color-success);
  }

  &.adjust-none {
    background: var(--bg-tertiary);
    border: 1px solid var(--border-color-strong);
  }
}

.metric-title {
  margin-bottom: var(--space-2);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.metric-value {
  font-size: var(--font-size-xl);
  font-weight: var(--font-weight-semibold);
  color: var(--text-primary);
}

.metric-detail {
  margin-top: var(--space-1);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.descriptions {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: var(--space-3);
  margin-bottom: var(--space-4);
  padding: var(--space-4);
  background: var(--bg-secondary);
  border-radius: var(--radius-md);
}

.desc-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-1) 0;
}

.desc-label {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.desc-value {
  font-weight: var(--font-weight-medium);
}

.desc-hint {
  margin-left: var(--space-2);
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

.alert {
  margin-bottom: var(--space-4);
  padding: var(--space-4);
  border-radius: var(--radius-md);

  &.alert-warning {
    background: var(--bg-warning-subtle);
    border: 1px solid var(--color-warning);
  }

  &.alert-success {
    background: var(--bg-success-subtle);
    border: 1px solid var(--color-success);
  }

  &.alert-info {
    background: var(--bg-tertiary);
    border: 1px solid var(--border-color-strong);
  }
}

.alert-title {
  margin-bottom: var(--space-2);
  font-weight: var(--font-weight-semibold);
}

.alert-content {
  font-size: var(--font-size-sm);
  line-height: var(--line-height-loose);

  div {
    margin: var(--space-1) 0;
  }
}

.strategy-card {
  margin-top: var(--space-4);
  padding: var(--space-4);
  background: var(--bg-secondary);
  border-radius: var(--radius-md);
}

.strategy-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
  font-weight: var(--font-weight-semibold);
}

.strategy-content {
  font-size: var(--font-size-sm);
  line-height: var(--line-height-loose);

  p {
    margin: var(--space-2) 0;
  }

  ul {
    margin: var(--space-2) 0;
    padding-left: var(--space-5);

    li {
      margin: var(--space-1) 0;
    }
  }
}
</style>
