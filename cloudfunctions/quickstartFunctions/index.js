const cloud = require("wx-server-sdk");
cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV,
});

const db = cloud.database();
const medicineFields = ["药名", "柜号", "层号", "行号", "列号", "保质期", "价格"];

const isAdmin = async (openid) => {
  const collection = db.collection("user_admin");
  const identifiers = [
    { _openid: openid },
    { openid },
    { userId: openid },
    { _id: openid },
  ];
  for (const identifier of identifiers) {
    const result = await collection.where(identifier).count();
    if (result.total > 0) {
      return true;
    }
  }
  return false;
};

const checkAdmin = async () => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) {
    throw new Error("Unable to identify the current user");
  }
  return {
    openid: OPENID,
    isAdmin: await isAdmin(OPENID),
  };
};

const parseCsv = (content) => {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (inQuotes) {
      if (character === '"' && content[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        inQuotes = false;
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      inQuotes = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (character === "\r" && content[index + 1] === "\n") {
        index += 1;
      }
    } else {
      field += character;
    }
  }

  if (inQuotes) {
    throw new Error("CSV contains an unclosed quoted field");
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
};

// 获取openid
const getOpenId = async () => {
  // 获取基础信息
  const wxContext = cloud.getWXContext();
  return {
    openid: wxContext.OPENID,
    appid: wxContext.APPID,
    unionid: wxContext.UNIONID,
  };
};

// 获取小程序二维码
const getMiniProgramCode = async () => {
  // 获取小程序二维码的buffer
  const resp = await cloud.openapi.wxacode.get({
    path: "pages/index/index",
  });
  const { buffer } = resp;
  // 将图片上传云存储空间
  const upload = await cloud.uploadFile({
    cloudPath: "code.png",
    fileContent: buffer,
  });
  return upload.fileID;
};

// 创建集合
const createCollection = async () => {
  try {
    // 创建集合
    await db.createCollection("sales");
    await db.collection("sales").add({
      // data 字段表示需新增的 JSON 数据
      data: {
        region: "华东",
        city: "上海",
        sales: 11,
      },
    });
    await db.collection("sales").add({
      // data 字段表示需新增的 JSON 数据
      data: {
        region: "华东",
        city: "南京",
        sales: 11,
      },
    });
    await db.collection("sales").add({
      // data 字段表示需新增的 JSON 数据
      data: {
        region: "华南",
        city: "广州",
        sales: 22,
      },
    });
    await db.collection("sales").add({
      // data 字段表示需新增的 JSON 数据
      data: {
        region: "华南",
        city: "深圳",
        sales: 22,
      },
    });
    return {
      success: true,
    };
  } catch (e) {
    // 这里catch到的是该collection已经存在，从业务逻辑上来说是运行成功的，所以catch返回success给前端，避免工具在前端抛出异常
    return {
      success: true,
      data: "create collection success",
    };
  }
};

// 查询数据
const selectRecord = async () => {
  // 返回数据库查询结果
  return await db.collection("sales").get();
};

const searchMedAddr = async (event) => {
  const { medicineNames } = event;
  if (
    !Array.isArray(medicineNames) ||
    medicineNames.length > 10 ||
    medicineNames.some(
      (name) =>
        typeof name !== "string" || !name.trim() || name.trim().length > 50,
    )
  ) {
    throw new Error("medicineNames must be an array of up to 10 medicine names");
  }

  const records = [];
  const seenIds = new Set();
  for (const medicineName of new Set(
    medicineNames.map((name) => name.trim()),
  )) {
    const escapedName = medicineName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const result = await db
      .collection("med_addr")
      .where({
        药名: db.RegExp({
          regexp: escapedName,
          options: "i",
        }),
      })
      .limit(100)
      .get();

    for (const record of result.data) {
      if (seenIds.has(record._id)) {
        continue;
      }
      seenIds.add(record._id);
      records.push({
        药名: record.药名,
        柜号: record.柜号,
        层号: record.层号,
        行号: record.行号,
        列号: record.列号,
        保质期: record.保质期,
        价格: record.价格,
      });
    }
  }

  return { records };
};

const ocrMedicineImage = async (event) => {
  const { fileID } = event;
  const { OPENID } = cloud.getWXContext();
  if (
    !OPENID ||
    typeof fileID !== "string" ||
    !fileID.includes(`/medicine-images/${OPENID}/`)
  ) {
    throw new Error("The image must be uploaded by the current user");
  }

  try {
    const tempFileResult = await cloud.getTempFileURL({
      fileList: [fileID],
    });
    const tempFile = tempFileResult.fileList[0];
    if (!tempFile || !tempFile.tempFileURL) {
      throw new Error("Unable to get a temporary image URL");
    }
    const ocrResult = await cloud.openapi.ocr.printedText({
      type: "photo",
      imgUrl: tempFile.tempFileURL,
    });
    const text = Array.isArray(ocrResult.items)
      ? ocrResult.items.map((item) => item.text || "").join("\n")
      : typeof ocrResult.text === "string"
        ? ocrResult.text
        : "";
    return { text };
  } finally {
    await cloud.deleteFile({
      fileList: [fileID],
    });
  }
};

const importMedicineCsv = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID || !(await isAdmin(OPENID))) {
    throw new Error("Only administrators can import medicine records");
  }

  const { csvContent } = event;
  if (
    typeof csvContent !== "string" ||
    Buffer.byteLength(csvContent, "utf8") > 1024 * 1024
  ) {
    throw new Error("CSV content must not exceed 1 MB");
  }

  const rows = parseCsv(csvContent);
  if (!rows.length) {
    throw new Error("CSV file is empty");
  }
  const headers = rows.shift().map((header) =>
    header.replace(/^\uFEFF/, "").trim(),
  );
  const missingFields = medicineFields.filter(
    (field) => !headers.includes(field),
  );
  if (missingFields.length) {
    throw new Error(`CSV is missing columns: ${missingFields.join(", ")}`);
  }

  const records = [];
  for (const [index, values] of rows.entries()) {
    if (values.every((value) => !value.trim())) {
      continue;
    }
    if (values.length !== headers.length) {
      throw new Error(`CSV row ${index + 2} has an unexpected number of columns`);
    }
    const record = {};
    for (const field of medicineFields) {
      record[field] = values[headers.indexOf(field)].trim();
    }
    if (!record.药名) {
      throw new Error(`CSV row ${index + 2} is missing 药名`);
    }
    records.push(record);
  }

  if (!records.length) {
    throw new Error("CSV contains no medicine records");
  }
  if (records.length > 500) {
    throw new Error("CSV cannot contain more than 500 medicine records");
  }

  let importedCount = 0;
  for (let index = 0; index < records.length; index += 20) {
    const batch = records.slice(index, index + 20);
    const results = await Promise.all(
      batch.map((record) =>
        db.collection("med_addr")
          .add({ data: record })
          .then(
            () => ({ success: true }),
            (error) => ({ success: false, error }),
          ),
      ),
    );
    const insertedCount = results.filter((result) => result.success).length;
    importedCount += insertedCount;
    if (insertedCount !== batch.length) {
      console.error(
        "Medicine CSV batch import failed",
        results.filter((result) => !result.success).map((result) => result.error),
      );
      return {
        success: false,
        count: importedCount,
      };
    }
  }
  return {
    success: true,
    count: importedCount,
  };
};

// 更新数据
const updateRecord = async (event) => {
  try {
    // 遍历修改数据库信息
    for (let i = 0; i < event.data.length; i++) {
      await db
        .collection("sales")
        .where({
          _id: event.data[i]._id,
        })
        .update({
          data: {
            sales: event.data[i].sales,
          },
        });
    }
    return {
      success: true,
      data: event.data,
    };
  } catch (e) {
    return {
      success: false,
      errMsg: e,
    };
  }
};

// 新增数据
const insertRecord = async (event) => {
  try {
    const insertRecord = event.data;
    // 插入数据
    await db.collection("sales").add({
      data: {
        region: insertRecord.region,
        city: insertRecord.city,
        sales: Number(insertRecord.sales),
      },
    });
    return {
      success: true,
      data: event.data,
    };
  } catch (e) {
    return {
      success: false,
      errMsg: e,
    };
  }
};

// 删除数据
const deleteRecord = async (event) => {
  try {
    await db
      .collection("sales")
      .where({
        _id: event.data._id,
      })
      .remove();
    return {
      success: true,
    };
  } catch (e) {
    return {
      success: false,
      errMsg: e,
    };
  }
};

// const getOpenId = require('./getOpenId/index');
// const getMiniProgramCode = require('./getMiniProgramCode/index');
// const createCollection = require('./createCollection/index');
// const selectRecord = require('./selectRecord/index');
// const updateRecord = require('./updateRecord/index');
// const fetchGoodsList = require('./fetchGoodsList/index');
// const genMpQrcode = require('./genMpQrcode/index');
// 云函数入口函数
exports.main = async (event, context) => {
  switch (event.type) {
    case "getOpenId":
      return await getOpenId();
    case "checkAdmin":
      return await checkAdmin();
    case "getMiniProgramCode":
      return await getMiniProgramCode();
    case "createCollection":
      return await createCollection();
    case "selectRecord":
      return await selectRecord();
    case "searchMedAddr":
      return await searchMedAddr(event);
    case "ocrMedicineImage":
      return await ocrMedicineImage(event);
    case "importMedicineCsv":
      return await importMedicineCsv(event);
    case "updateRecord":
      return await updateRecord(event);
    case "insertRecord":
      return await insertRecord(event);
    case "deleteRecord":
      return await deleteRecord(event);
  }
};
