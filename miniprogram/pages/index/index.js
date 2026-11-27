const AI_MODEL_GROUP = "cloudbase";
const AI_MODEL_NAME = "deepseek-v4.1-flash";
const MAX_CSV_SIZE = 1024 * 1024;

Page({
  data: {
    messages: [
      {
        id: "welcome",
        text: "告诉我药名，或发送药品图片，我帮你查找对应记录。",
        mine: false,
      },
    ],
    inputValue: "",
    scrollIntoView: "welcome",
    showMore: false,
    isGenerating: false,
    isAdmin: false,
    openid: "",
  },

  onLoad() {
    this.loadUserPermissions();
  },

  async loadUserPermissions() {
    try {
      const response = await wx.cloud.callFunction({
        name: "quickstartFunctions",
        data: {
          type: "checkAdmin",
        },
      });
      const permissions = response.result;
      if (
        !permissions ||
        typeof permissions.isAdmin !== "boolean" ||
        typeof permissions.openid !== "string"
      ) {
        throw new Error("Invalid user permission response");
      }
      this.setData({
        isAdmin: permissions.isAdmin,
        openid: permissions.openid,
      });
      return permissions;
    } catch (error) {
      console.error("Failed to load user permissions", error);
      this.setData({
        isAdmin: false,
        openid: "",
      });
      wx.showToast({
        title: "权限检查失败，CSV 导入暂不可用",
        icon: "none",
      });
      return null;
    }
  },

  onInput(e) {
    this.setData({
      inputValue: e.detail.value,
    });
  },

  hasAIModel() {
    const ai = wx.cloud && wx.cloud.extend && wx.cloud.extend.AI;
    return !!ai && typeof ai.createModel === "function";
  },

  async sendMessage() {
    const text = this.data.inputValue.trim();
    if (!text || this.data.isGenerating) {
      return;
    }
    if (!this.hasAIModel()) {
      wx.showToast({
        title: "请将微信基础库升级至 3.15.1 或以上",
        icon: "none",
      });
      return;
    }

    const userMessage = {
      id: `message-${Date.now()}`,
      text,
      mine: true,
    };
    const assistantMessage = {
      id: `${userMessage.id}-reply`,
      text: "",
      statusText: "正在查询药品信息...",
      mine: false,
    };
    this.setData({
      messages: this.data.messages.concat(userMessage, assistantMessage),
      inputValue: "",
      scrollIntoView: assistantMessage.id,
      showMore: false,
      isGenerating: true,
    });

    try {
      const reply = await this.findMedicineRecords(text);
      this.updateAssistantMessage(assistantMessage.id, reply);
    } catch (error) {
      console.error("Medicine search failed", error);
      this.removeAssistantMessage(assistantMessage.id);
      wx.showToast({
        title: "查询失败，请检查模型或云函数配置",
        icon: "none",
      });
    } finally {
      this.setData({
        isGenerating: false,
      });
    }
  },

  async findMedicineRecords(inputText) {
    const model = wx.cloud.extend.AI.createModel(AI_MODEL_GROUP);
    const intentResponse = await model.generateText({
      model: AI_MODEL_NAME,
      messages: [
        {
          role: "system",
          content:
            '从用户输入中提取明确提到的药品名称，优先保留原文中的药名片段，返回 JSON：{"medicineNames":["药名"]}。不要根据症状推测或推荐药品；没有明确药名时返回 {"medicineNames":[]}。不要输出 JSON 以外的内容。',
        },
        {
          role: "user",
          content: inputText,
        },
      ],
    });
    const responseContent =
      intentResponse &&
      intentResponse.choices &&
      intentResponse.choices[0] &&
      intentResponse.choices[0].message &&
      intentResponse.choices[0].message.content;
    if (typeof responseContent !== "string") {
      throw new Error("AI returned an invalid medicine search query");
    }

    const jsonContent = responseContent.match(/\{[\s\S]*\}/);
    if (!jsonContent) {
      throw new Error("AI did not return medicine names as JSON");
    }
    const intent = JSON.parse(jsonContent[0]);
    const normalize = (value) =>
      value.toLowerCase().replace(/[\s，。,.、:：;；!?！？\-_/]+/g, "");
    if (
      !intent ||
      !Array.isArray(intent.medicineNames) ||
      intent.medicineNames.length > 10 ||
      intent.medicineNames.some(
        (name) =>
          typeof name !== "string" ||
          !name.trim() ||
          name.trim().length > 50 ||
          !normalize(inputText).includes(normalize(name.trim())),
      )
    ) {
      throw new Error("AI returned invalid medicine names");
    }
    if (!intent.medicineNames.length) {
      return "无符合记录";
    }

    const searchResponse = await wx.cloud.callFunction({
      name: "quickstartFunctions",
      data: {
        type: "searchMedAddr",
        medicineNames: intent.medicineNames,
      },
    });
    const records = searchResponse.result && searchResponse.result.records;
    if (!Array.isArray(records)) {
      throw new Error("Medicine search returned an invalid result");
    }

    const valueOrDash = (value) =>
      value === undefined || value === null || value === "" ? "—" : value;
    return records.length
      ? `找到 ${records.length} 条符合记录：\n${records
          .map(
            (record, index) =>
              `${index + 1}. ${valueOrDash(record.药名)}｜柜号：${valueOrDash(
                record.柜号,
              )}｜层号：${valueOrDash(record.层号)}｜行号：${valueOrDash(
                record.行号,
              )}｜列号：${valueOrDash(record.列号)}｜保质期：${valueOrDash(
                record.保质期,
              )}｜价格：${valueOrDash(record.价格)}`,
          )
          .join("\n")}`
      : "无符合记录";
  },

  async chooseImage() {
    this.setData({ showMore: false });
    if (this.data.isGenerating) {
      return;
    }
    if (!this.hasAIModel()) {
      wx.showToast({
        title: "请将微信基础库升级至 3.15.1 或以上",
        icon: "none",
      });
      return;
    }

    let openid = this.data.openid;
    if (!openid) {
      const permissions = await this.loadUserPermissions();
      openid = permissions && permissions.openid;
    }
    if (!openid) {
      return;
    }

    wx.chooseMedia({
      count: 1,
      mediaType: ["image"],
      sourceType: ["album", "camera"],
      success: (result) => {
        const file = result.tempFiles[0];
        this.searchImage(file, openid);
      },
    });
  },

  async searchImage(file, openid) {
    if (this.data.isGenerating) {
      wx.showToast({
        title: "请等待当前操作完成",
        icon: "none",
      });
      return;
    }
    const imageMessage = {
      id: `image-${Date.now()}`,
      imagePath: file.tempFilePath,
      mine: true,
    };
    const assistantMessage = {
      id: `${imageMessage.id}-reply`,
      text: "",
      statusText: "正在识别图片并查询药品...",
      mine: false,
    };
    this.setData({
      messages: this.data.messages.concat(imageMessage, assistantMessage),
      scrollIntoView: assistantMessage.id,
      isGenerating: true,
      showMore: false,
    });

    try {
      const extension = file.tempFilePath.match(/\.(png|jpe?g|webp)$/i);
      const suffix = extension ? extension[1].toLowerCase() : "jpg";
      const upload = await wx.cloud.uploadFile({
        cloudPath: `medicine-images/${openid}/${Date.now()}-${Math.random()
          .toString(36)
          .slice(2)}.${suffix}`,
        filePath: file.tempFilePath,
      });
      const ocrResponse = await wx.cloud.callFunction({
        name: "quickstartFunctions",
        data: {
          type: "ocrMedicineImage",
          fileID: upload.fileID,
        },
      });
      const recognizedText = ocrResponse.result && ocrResponse.result.text;
      const reply = recognizedText
        ? await this.findMedicineRecords(recognizedText)
        : "无符合记录";
      this.updateAssistantMessage(assistantMessage.id, reply);
    } catch (error) {
      console.error("Medicine image OCR failed", error);
      this.removeAssistantMessage(assistantMessage.id);
      wx.showToast({
        title: "图片识别或查询失败，请重试",
        icon: "none",
      });
    } finally {
      this.setData({
        isGenerating: false,
      });
    }
  },

  async chooseCsv() {
    this.setData({ showMore: false });
    if (!this.data.isAdmin) {
      wx.showToast({
        title: "仅管理员可以导入 CSV",
        icon: "none",
      });
      return;
    }
    if (this.data.isGenerating) {
      return;
    }

    wx.chooseMessageFile({
      count: 1,
      type: "file",
      extension: ["csv"],
      success: (result) => {
        const file = result.tempFiles[0];
        if (!file.name || !file.name.toLowerCase().endsWith(".csv")) {
          wx.showToast({
            title: "请选择 CSV 文件",
            icon: "none",
          });
          return;
        }
        if (file.size > MAX_CSV_SIZE) {
          wx.showToast({
            title: "CSV 文件不能超过 1 MB",
            icon: "none",
          });
          return;
        }

        wx.getFileSystemManager().readFile({
          filePath: file.path || file.tempFilePath,
          encoding: "utf8",
          success: (readResult) =>
            this.importCsv(file.name, readResult.data),
          fail: (error) => {
            console.error("Failed to read CSV file", error);
            wx.showToast({
              title: "读取 CSV 失败",
              icon: "none",
            });
          },
        });
      },
    });
  },

  async importCsv(fileName, csvContent) {
    if (this.data.isGenerating) {
      wx.showToast({
        title: "请等待当前操作完成",
        icon: "none",
      });
      return;
    }
    const userMessage = {
      id: `csv-${Date.now()}`,
      text: `导入文件：${fileName}`,
      mine: true,
    };
    const assistantMessage = {
      id: `${userMessage.id}-reply`,
      text: "",
      statusText: "正在导入 CSV...",
      mine: false,
    };
    this.setData({
      messages: this.data.messages.concat(userMessage, assistantMessage),
      scrollIntoView: assistantMessage.id,
      isGenerating: true,
    });

    try {
      const response = await wx.cloud.callFunction({
        name: "quickstartFunctions",
        data: {
          type: "importMedicineCsv",
          csvContent,
        },
      });
      const result = response.result;
      if (
        !result ||
        typeof result.success !== "boolean" ||
        !Number.isInteger(result.count)
      ) {
        throw new Error("CSV import returned an invalid result");
      }
      if (!result.success) {
        this.updateAssistantMessage(
          assistantMessage.id,
          `CSV 导入未完成，已新增 ${result.count} 条。请检查数据库后再重试。`,
        );
        wx.showToast({
          title: "部分数据可能已导入，请先检查",
          icon: "none",
        });
        return;
      }
      this.updateAssistantMessage(
        assistantMessage.id,
        `CSV 导入完成，新增 ${result.count} 条药品记录。`,
      );
    } catch (error) {
      console.error("Medicine CSV import failed", error);
      this.removeAssistantMessage(assistantMessage.id);
      wx.showToast({
        title: "CSV 导入失败，请检查文件内容",
        icon: "none",
      });
    } finally {
      this.setData({
        isGenerating: false,
      });
    }
  },

  updateAssistantMessage(messageId, text) {
    const messages = this.data.messages.map((message) =>
      message.id === messageId ? { ...message, text } : message,
    );
    this.setData({
      messages,
      scrollIntoView: messageId,
    });
  },

  removeAssistantMessage(messageId) {
    this.setData({
      messages: this.data.messages.filter(
        (message) => message.id !== messageId,
      ),
    });
  },

  toggleMore() {
    this.setData({
      showMore: !this.data.showMore,
    });
  },

  onEmoji() {
    this.setData({
      inputValue: `${this.data.inputValue}😊`,
    });
  },
});
