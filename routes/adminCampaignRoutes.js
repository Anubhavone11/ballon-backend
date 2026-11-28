const router = require('express').Router();
const c = require('../controllers/adminCampaignController');
const { auth } = require('../middleware/auth'); // same admin guard as adminBookingRoutes

router.use(auth);

router.post('/campaigns', c.createCampaign);
router.post('/campaigns/preview-audience', c.previewAudience);
router.post('/campaigns/test', c.testSend);
router.get('/campaigns', c.listCampaigns);
router.get('/campaigns/:id', c.getCampaign);
router.get('/campaigns/:id/recipients', c.getRecipients);
router.post('/campaigns/:id/send', c.sendCampaign);
router.post('/campaigns/:id/cancel', c.cancelCampaign);

router.get('/audience/search', c.searchAudience);

router.get('/groups', c.listGroups);
router.get('/groups/:id', c.getGroup);
router.post('/groups', c.createGroup);
router.post('/groups/:id/members', c.addGroupMembers);
router.delete('/groups/:id/members', c.removeGroupMembers);
router.delete('/groups/:id', c.deleteGroup);

module.exports = router;