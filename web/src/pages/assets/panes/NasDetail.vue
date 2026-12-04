<script setup>
// 网盘素材详情：服务端 md 缩略图（绝不加载原图）、名称、大小、时间、位置。
// 操作只有「固定到画布（复制入库）」「下载原图」「复制路径」，不提供删除 / 改名 / 移动。
import { computed, ref, watch } from 'vue';
import NvIcon from '../../../components/NvIcon.vue';
import { setStatus } from '../lib/state.js';
import { copyText } from '../lib/util.js';
import * as N from '../lib/nas.js';

const props = defineProps({ item: { type: Object, default: null } });
const NAS = N.NAS;
const kind = computed(() => (props.item ? N.entryKind(props.item) : 'image'));
const media = computed(() => (props.item ? N.entryThumb(props.item, 'md') : ''));
const canPreview = computed(() => kind.value === 'image' || kind.value === 'video');
// md 缩略图也可能 415 / 404（类型不支持或文件被删）：失败后退成占位，不显示破图
const imgFailed = ref(false);
watch(() => (props.item ? N.entryId(props.item) : ''), () => { imgFailed.value = false; });
const state = computed(() => (props.item ? NAS.importing[N.entryId(props.item)] || '' : ''));
const folder = computed(() => {
    const path = String((props.item && props.item.path) || '');
    const cut = path.lastIndexOf('/');
    return cut > 0 ? path.slice(0, cut) : '';
});
async function copyPath() {
    setStatus((await copyText((props.item && props.item.path) || '')) ? '已复制网盘路径' : '复制失败，请手动复制');
}
</script>

<template>
    <aside class="am-det">
        <template v-if="!item">
            <div class="am-ph"><div class="pt"><b>网盘素材</b><span>选择一张素材查看详情</span></div></div>
            <div class="am-dsc">
                <div class="am-empty"><NvIcon name="image" /><span>还没有选中素材</span></div>
                <div class="am-sec">
                    <div class="am-sech"><b>怎么用</b></div>
                    <div class="am-gp">把卡片直接拖进画布，画布只记网盘路径（引用，不占空间）。要落到本地素材库时点卡片右上角的图钉，或下面的「固定到画布」。</div>
                </div>
            </div>
        </template>
        <template v-else>
            <div class="am-ph">
                <div class="pt"><b>网盘素材</b><span>{{ N.entryKindLabel(item) }}</span></div>
                <div class="pa">
                    <button type="button" class="am-ib" title="下载原图" @click="N.downloadEntry(item)"><NvIcon name="download" /></button>
                    <button type="button" class="am-ib" title="复制网盘路径" @click="copyPath"><NvIcon name="link" /></button>
                </div>
            </div>
            <div class="am-dsc">
                <div class="am-dm static">
                    <img v-if="canPreview && media && !imgFailed" :src="media" :alt="N.entryName(item)" draggable="false" loading="lazy" @error="imgFailed = true">
                    <span v-else class="fi">
                        <NvIcon :name="imgFailed ? 'image' : kind === 'audio' ? 'music' : 'file'" />
                        <span>{{ imgFailed ? '缩略图不可用' : N.entryKindLabel(item) }}</span>
                    </span>
                </div>
                <div class="am-dn plain">{{ N.entryName(item) }}</div>
                <div class="am-kv">
                    <div><span>类型</span><b>{{ N.entryKindLabel(item) }}</b></div>
                    <div><span>大小</span><b>{{ N.entrySizeText(item) || '未知' }}</b></div>
                    <div><span>修改时间</span><b>{{ N.entryDateText(item) || '未知' }}</b></div>
                    <div><span>来源</span><b>群晖网盘</b></div>
                </div>
                <div class="am-url">{{ item.path }}</div>
                <button type="button" class="am-wbtn" :disabled="state === 'busy' || state === 'ok'" @click="N.importEntry(item)">
                    <span v-if="state === 'busy'" class="am-spin"></span>
                    <NvIcon v-else :name="state === 'ok' ? 'check' : 'pin'" />
                    {{ state === 'busy' ? '正在复制入库…' : state === 'ok' ? '已固定到画布素材库' : '固定到画布（复制入库）' }}
                </button>
                <div class="am-sec">
                    <div class="am-sech"><b>引用使用</b></div>
                    <div class="am-gp">拖到画布 = 引用节点：画布只记 source / nasPath / thumbUrl，网格走缩略图，用到原图时后端再按需取。</div>
                </div>
                <div v-if="N.entryDirSegments(item).length" class="am-sec">
                    <div class="am-sech"><b>搜索位置</b></div>
                    <div class="am-url">{{ N.entryLocation(item) }}</div>
                </div>
                <div v-if="folder" class="am-sec">
                    <div class="am-sech"><b>所在目录</b></div>
                    <div class="am-url">{{ folder }}</div>
                </div>
            </div>
        </template>
    </aside>
</template>
