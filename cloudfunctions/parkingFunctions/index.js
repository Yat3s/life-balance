const cloud = require('wx-server-sdk');
const { createParkingService } = require('./parking-service');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const service = createParkingService({ db });

exports.main = async (event) => {
  try {
    return await service.handleEvent(event || {});
  } catch (error) {
    console.error('parkingFunctions error:', error);
    return {
      code: -1,
      message: error.message || 'Failed to process parking request',
      data: null,
    };
  }
};
