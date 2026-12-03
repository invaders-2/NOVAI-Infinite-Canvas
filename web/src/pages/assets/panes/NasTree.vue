<script setup>
// 网盘左栏：只做目录层级。展开某个目录时才拉它的子目录（懒加载），浏览到深层目录时会自动展开到当前层。
// 网盘能力边界只有「看 / 传 / 建文件夹」，这里不提供删除、改名、移动入口。
import { computed } from 'vue';
import NvIcon from '../../../components/NvIcon.vue';
import * as N from '../lib/nas.js';

const NAS = N.NAS;
const rows = computed(() => {
    const out = [];
    const walk = (node, depth) => {
        out.push({ node, depth });
        if (node.expanded) (node.children || []).forEach(child => walk(child, depth + 1));
    };
    if (NAS.tree) walk(NAS.tree, 0);
    return out;
});
const usable = computed(() => N.nasUsable());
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
            <div class="pt"><b>网盘目录</b><span>{{ NAS.root || '群晖 NAS' }}</span></div>
            <div class="pa"><span class="nv-badge" :class="{ danger: NAS.errorKind === 'denied' || (NAS.status && !NAS.status.reachable) }">{{ NAS.errorKind === 'denied' ? '无权限' : N.statusText() }}</span></div>
        </div>
        <template v-if="rows.length">
            <div v-for="row in rows" :key="row.node.path || '__root__'" class="am-tr" :class="{ par: row.depth === 0, 'is-on': row.node.path === NAS.path }"
                 :style="{ paddingLeft: 6 + row.depth * 16 + 'px' }" role="button" tabindex="0" :aria-current="row.node.path === NAS.path ? 'true' : null"
                 @click="open(row.node)" @keydown.enter.prevent="open(row.node)" @keydown.space.prevent="open(row.node)">
                <button v-if="row.depth" type="button" class="am-caret" :class="{ open: row.node.expanded, sp: row.node.loaded && !(row.node.children || []).length }"
                        :title="row.node.expanded ? '收起' : '展开子目录'" :aria-label="row.node.expanded ? '收起' : '展开子目录'" @click.stop="caret(row.node)">
                    <span v-if="row.node.loading" class="am-spin"></span>
                    <NvIcon v-else name="chevr" />
                </button>
                <span v-else class="am-caret open"><NvIcon name="chevr" /></span>
                <NvIcon :name="row.depth ? 'folder' : 'cloud'" /><b>{{ row.node.name }}</b>
            </div>
        </template>
        <div v-else class="am-temp">{{ usable ? '正在读取网盘目录…' : '网盘暂不可用' }}</div>
        <div class="am-hint">只加载展开的层级。这里可以浏览、上传、新建文件夹，更多管理操作请到群晖网盘里做。</div>
    </aside>
</template>
