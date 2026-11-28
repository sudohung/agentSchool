/**
 * 设置页：查看后端连接状态、登录模式、引擎健康
 */

const auth = require('../../utils/auth');
const storage = require('../../utils/storage');
const config = require('../../config');
const { request } = require('../../utils/request');

Page({
    data: {
        baseUrl: config.BASE_URL,
        loginMode: '',
        allowDevLogin: false,
        user: null,
        engines: [],
        healthOk: false,
        healthLoading: true,
        healthError: '',
        models: [],
        catalogCount: 0,
        visionCount: 0,
        modelForm: { label: '', providerID: '', modelID: '' },
    },

    onShow() {
        this.setData({ user: storage.get(storage.KEYS.USER) });
        this.checkHealth();
        this.loadModels();
    },

    /**
     * 模型条目 + 引擎目录
     */
    async loadModels() {
        try {
            const res = await request({ path: '/api/models' });
            this.setData({
                models: res.models || [],
                catalogCount: (res.catalog || []).length,
                visionCount: (res.catalog || []).filter((item) => item.vision).length,
            });
        } catch (error) {
            // 模型列表失败不阻塞设置页其它信息
        }
    },

    /**
     * 添加模型表单输入
     * @param {Object} e
     */
    onModelField(e) {
        const field = e.currentTarget.dataset.field;
        this.setData({ [`modelForm.${field}`]: e.detail.value });
    },

    /** 添加自定义模型 */
    async onAddModel() {
        const form = this.data.modelForm;
        if (!form.providerID.trim() || !form.modelID.trim()) {
            wx.showToast({ title: 'providerID 与 modelID 必填', icon: 'none' });
            return;
        }
        try {
            await request({
                path: '/api/models',
                method: 'POST',
                data: { label: form.label.trim(), providerID: form.providerID.trim(), modelID: form.modelID.trim() },
            });
            wx.showToast({ title: '已添加', icon: 'success' });
            this.setData({ modelForm: { label: '', providerID: '', modelID: '' } });
            this.loadModels();
        } catch (error) {
            wx.showToast({ title: error.message || '添加失败', icon: 'none' });
        }
    },

    /**
     * 删除自定义模型
     * @param {Object} e
     */
    onRemoveModel(e) {
        const key = e.currentTarget.dataset.key;
        wx.showModal({
            title: '删除模型',
            content: '确定删除该自定义模型条目？',
            success: async (res) => {
                if (!res.confirm) return;
                try {
                    await request({ path: `/api/models/${key}`, method: 'DELETE' });
                    this.loadModels();
                } catch (error) {
                    wx.showToast({ title: error.message || '删除失败', icon: 'none' });
                }
            },
        });
    },

    /**
     * 探测后端与引擎状态
     */
    async checkHealth() {
        this.setData({ healthLoading: true, healthError: '' });
        try {
            const res = await request({ path: '/api/health', auth: false, timeout: 15000 });
            this.setData({
                healthOk: Boolean(res.ok),
                loginMode: res.mode || '',
                allowDevLogin: Boolean(res.allowDevLogin),
                engines: (res.engines || []).map((item) => ({
                    ...item,
                    statusText: item.ok ? '在线' : '离线',
                })),
                healthLoading: false,
            });
        } catch (error) {
            this.setData({
                healthOk: false,
                healthLoading: false,
                healthError: error.message || '无法连接后端',
            });
        }
    },

    /**
     * 重新登录
     */
    async onRelogin() {
        wx.showLoading({ title: '登录中', mask: true });
        try {
            auth.logout();
            const result = await auth.ensureLogin(true);
            wx.hideLoading();
            wx.showToast({ title: '登录成功', icon: 'success' });
            this.setData({ user: result.user });
        } catch (error) {
            wx.hideLoading();
            wx.showToast({ title: error.message || '登录失败', icon: 'none' });
        }
    },

    /**
     * 复制后端地址，方便在开发者工具里核对
     */
    onCopyBaseUrl() {
        wx.setClipboardData({ data: config.BASE_URL });
    },
});