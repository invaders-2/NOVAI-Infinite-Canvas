<script setup>
// 网盘左栏：只做目录层级。展开某个目录时才拉它的子目录（懒加载），浏览到深层目录时会自动展开到当前层。
// 网盘能力边界只有「看 / 传 / 建文件夹」，这里不提供删除、改名、移动入口。
import { computed } from 'vue';
import NvIcon from '../../../components/NvIcon.vue';
import * as N from '../lib/nas.js';
import { sourceById, isExited, openAddModal } from '../lib/nasSources.js';

const NAS = N.NAS;
// 行由 lib 统一展开：顺序来自每个目录自己的子目录列表，缩进 = 相对网盘根的路径段数，
// 不再用「节点里遍历 children」的递归深度，避免某次错挂把同级目录缩进到别人子级
const rows = computed(() => N.treeRows());
const usable = computed(() => N.nasUsable());
const exited = computed(() => {
    const source = sourceById(NAS.sourceId || N.getActiveSourceId());
    return !!source && isExited(source);
});
// 还没添加网盘：中性徽章 + 简短空态，不按故障标红
const unconfigured = computed(() => !!(NAS.status && NAS.status.configured === false));
const badgeText = computed(() => {
    if (unconfigured.value) return '未配置';
    if (exited.value) return '已退出';
    if (NAS.errorKind === 'denied') return '无权限';
    return N.statusText();
});
const badgeDanger = computed(() => !unconfigured.value
    && (exited.value || NAS.errorKind === 'denied' || !!(NAS.status && NAS.status.enabled && !NAS.status.reachable)));
function addNas() { void openAddModal(); }
function open(node) {
    if (!usable.value) return;
    void N.browse(node.path, 0);
}
function caret(node) {
    if (!usable.value) return;
    void N.toggleNode(node);
}
</script>

<template>
    <aside class="am-nav">
        <div class="am-ph">
            <div class="pt"><b>网盘目录</b><span>{{ NAS.root || (unconfigured ? '未添加网盘' : '网盘') }}</span></div>
            <div class="pa"><span class="nv-badge" :class="{ danger: badgeDanger }">{{ badgeText }}</span></div>
        </div>
        <template v-if="rows.length">
            <div v-for="row in rows" :key="row.node.path || '__root__'" class="am-tr" :class="{ par: row.depth === 0, 'is-on': row.node.path === NAS.path }"
                 :style="{ paddingLeft: 6 + row.depth * 16 + 'px' }" :data-depth="row.depth" :data-path-depth="N.pathDepth(row.node.path)"
                 role="button" tabindex="0" :aria-current="row.node.path === NAS.path ? 'true' : null"
                 @click="open(row.node)" @keydown.enter.prevent="open(row.node)" @keydown.space.prevent="open(row.node)">
                <button v-if="row.depth" type="button" class="am-caret" :class="{ open: row.node.expanded, sp: row.node.loaded && !N.childPaths(row.node.path).length }"
                        :title="row.node.expanded ? '收起' : '展开子目录'" :aria-label="row.node.expanded ? '收起' : '展开子目录'" @click.stop="caret(row.node)">
                    <span v-if="row.node.loading" class="am-spin"></span>
                    <NvIcon v-else name="chevr" />
                </button>
                <span v-else class="am-caret open"><NvIcon name="chevr" /></span>
                <NvIcon :name="row.depth ? 'folder' : 'cloud'" /><b>{{ row.node.name }}</b>
            </div>
        </template>
        <div v-else-if="unconfigured" class="am-temp am-temp-cta">
            <span>还没有添加网盘，添加后在这里展开目录</span>
            <button type="button" class="nv-btn sm" @click="addNas"><NvIcon name="plus" />添加网盘</button>
        </div>
        <div v-else class="am-temp">{{ usable ? '正在读取网盘目录…' : '网盘暂不可用' }}</div>
        <div class="am-hint">只加载展开的层级。这里可以浏览、上传、新建文件夹，更多管理操作请到网盘服务端进行。</div>
    </aside>
</template>
