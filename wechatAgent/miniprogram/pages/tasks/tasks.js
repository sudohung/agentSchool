/**
 * 定时任务管理：列表 / 新建 / 立即执行 / 暂停恢复 / 删除
 * 后端代理 opencode-scheduler（MCP），ai 任务可绑定当前对话做结果回传
 */

const { request } = require('../../utils/request');

/** 任务状态中文 */
const STATUS_TEXT = {
    active: '待执行',
    paused: '已暂停',
    completed: '已完成',
    failed: '失败',
    running: '执行中',
};

Page({
    data: {
        jobs: [],
        loading: true,
        error: '',
        showForm: false,
        sessionId: '',
        submitting: false,
        form: {
            name: '',
            type: 'bash',
            scheduleType: 'once',
            cronExpr: '',
            runAt: '',
            command: '',
            prompt: '',
            bind: false,
        },
    },

    onLoad(query) {
        this.setData({ sessionId: query.id || '' });
    },

    onShow() {
        this.load();
    },

    onPullDownRefresh() {
        this.load().finally(() => wx.stopPullDownRefresh());
    },

    /**
     * 拉任务列表
     */
    async load() {
        this.setData({ loading: true, error: '' });
        try {
            const res = await request({ path: '/api/jobs' });
            this.setData({
                jobs: (res.jobs || []).map(toViewJob),
                loading: false,
            });
        } catch (error) {
            this.setData({ loading: false, error: error.message || '加载失败' });
        }
    },

    /** 展开/收起新建表单 */
    onToggleForm() {
        this.setData({ showForm: !this.data.showForm });
    },

    /**
     * 表单输入
     * @param {Object} e
     */
    onField(e) {
        const field = e.currentTarget.dataset.field;
        this.setData({ [`form.${field}`]: e.detail.value });
    },

    /** 任务类型 */
    onPickType() {
        wx.showActionSheet({
            itemList: ['bash（执行命令）', 'ai（交给智能体）'],
            success: (res) => this.setData({ 'form.type': res.tapIndex === 0 ? 'bash' : 'ai' }),
        });
    },

    /** 调度方式 */
    onPickSchedule() {
        wx.showActionSheet({
            itemList: ['一次性（指定时间）', '循环（cron 表达式）'],
            success: (res) => this.setData({ 'form.scheduleType': res.tapIndex === 0 ? 'once' : 'cron' }),
        });
    },

    /** 结果回传开关 */
    onBindChange(e) {
        this.setData({ 'form.bind': e.detail.value });
    },

    /**
     * 提交新任务
     */
    async onSubmit() {
        const form = this.data.form;
        if (!form.name.trim()) {
            wx.showToast({ title: '请填写任务名称', icon: 'none' });
            return;
        }
        const body = {
            name: form.name.trim(),
            type: form.type,
            scheduleType: form.scheduleType,
        };
        if (form.scheduleType === 'cron') body.cronExpr = form.cronExpr.trim();
        else body.runAt = form.runAt.trim();
        if (form.type === 'bash') body.command = form.command.trim();
        else body.prompt = form.prompt.trim();
        if (form.bind && this.data.sessionId) body.bindSessionId = this.data.sessionId;

        this.setData({ submitting: true });
        try {
            await request({ path: '/api/jobs', method: 'POST', data: body });
            wx.showToast({ title: '已创建', icon: 'success' });
            this.setData({
                showForm: false,
                submitting: false,
                form: { name: '', type: 'bash', scheduleType: 'once', cronExpr: '', runAt: '', command: '', prompt: '', bind: false },
            });
            this.load();
        } catch (error) {
            this.setData({ submitting: false });
            wx.showToast({ title: error.message || '创建失败', icon: 'none' });
        }
    },

    /**
     * 立即执行一次
     * @param {Object} e
     */
    async onRun(e) {
        const job = this.data.jobs[Number(e.currentTarget.dataset.index)];
        wx.showLoading({ title: '执行中…', mask: true });
        try {
            const res = await request({ path: `/api/jobs/${job.id}/run`, method: 'POST', timeout: 300000 });
            wx.hideLoading();
            const result = res.result || {};
            wx.showModal({
                title: `执行${result.status === 'success' ? '成功' : '失败'}（${result.durationMs || 0}ms）`,
                content: String(result.output || result.error || '无输出').slice(0, 500),
                showCancel: false,
            });
            this.load();
        } catch (error) {
            wx.hideLoading();
            wx.showToast({ title: error.message || '执行失败', icon: 'none' });
        }
    },

    /**
     * 暂停 / 恢复
     * @param {Object} e
     */
    async onTogglePause(e) {
        const job = this.data.jobs[Number(e.currentTarget.dataset.index)];
        const action = job.status === 'paused' ? 'resume' : 'pause';
        try {
            await request({ path: `/api/jobs/${job.id}/${action}`, method: 'POST' });
            this.load();
        } catch (error) {
            wx.showToast({ title: error.message || '操作失败', icon: 'none' });
        }
    },

    /**
     * 详情
     * @param {Object} e
     */
    async onDetail(e) {
        const job = this.data.jobs[Number(e.currentTarget.dataset.index)];
        try {
            const res = await request({ path: `/api/jobs/${job.id}` });
            const detail = res.job || {};
            wx.showModal({
                title: detail.name || job.name,
                content: [
                    `类型：${detail.type}`,
                    `调度：${detail.scheduleType === 'cron' ? detail.cronExpr : (detail.runAtLocal || detail.runAt)}`,
                    `状态：${STATUS_TEXT[detail.status] || detail.status}`,
                    `下次：${detail.nextRunAtLocal || detail.nextRunAt || '-'}`,
                    `上次：${detail.lastRunAtLocal || detail.lastRunAt || '-'}`,
                    detail.type === 'bash' ? `命令：${detail.command}` : `提示词：${detail.prompt}`,
                    detail.sessionId ? `回传会话：${detail.sessionId}` : '',
                ].filter(Boolean).join('\n'),
                showCancel: false,
            });
        } catch (error) {
            wx.showToast({ title: error.message || '获取失败', icon: 'none' });
        }
    },

    /**
     * 删除
     * @param {Object} e
     */
    onRemove(e) {
        const index = Number(e.currentTarget.dataset.index);
        const job = this.data.jobs[index];
        wx.showModal({
            title: '删除任务',
            content: `确定删除「${job.name}」？`,
            success: async (res) => {
                if (!res.confirm) return;
                try {
                    await request({ path: `/api/jobs/${job.id}`, method: 'DELETE' });
                    this.load();
                } catch (error) {
                    wx.showToast({ title: error.message || '删除失败', icon: 'none' });
                }
            },
        });
    },
});

/**
 * 视图层任务
 * @param {Object} job
 */
function toViewJob(job) {
    return {
        ...job,
        statusText: STATUS_TEXT[job.status] || job.status,
        scheduleText: job.scheduleType === 'cron' ? `cron ${job.cronExpr}` : (job.runAtLocal || job.runAt || ''),
        nextText: job.nextRunAtLocal || job.nextRunAt || '-',
        typeText: job.type === 'ai' ? '智能体' : '命令',
    };
}
