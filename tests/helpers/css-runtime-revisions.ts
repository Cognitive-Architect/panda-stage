import { createHash } from 'node:crypto';
import { expect } from 'vitest';

// Issue #1427 approves new runtime bytes for these visual stylesheet owners.
// The split manifest and its historical receipts retain their original hashes.
const designV2Revisions: Record<string, { sha: string; length: number }> = {
  // #1637 F002 keeps docked header actions aligned and removes the old
  // portrait capabilities list. The original relocation receipts stay intact.
  G007: { sha: '64e8973a8f2153d9458e046f2254ee2e6fcb88ede73b2b3d5cf86225388d5cc5', length: 2766 },
  G079: { sha: '40303069fbd4ad1ec963244dd3b7413c85fd7473cf10353f3b81a234ecebe379', length: 2497 },
  // Issues #1432–#1434 retire the replaced drawer and layout selectors.
  G049: { sha: '8779cc0e3c4fa0750935bca33da52fa2333ee794837de7c28b9df4ecf09293b3', length: 5944 },
  // R07-FIX (#1517) retires the BottomWorkspace-only height/resize rules.
  G012: { sha: 'de937da9d8bfef32e05d60d5a1eef26d6d7cb04a9b12b8b88f515e0eb762af23', length: 6727 },
  G063: { sha: 'daed43db2ccc479cfe94c96698c13352b0424533dca2afa3a35dc8a26af5a339', length: 2935 },
  // R07-FIX (#1517) retires the historical 03-terminal slice copy; the
  // reviewed G026 runtime bytes are pinned here instead.
  G026: { sha: '41e8ca8620a26cb14aaf74f3e4cc5f834a07ac05d848ff8119bd167f59f3bcb3', length: 5883 },
  // Issue #1513 retires the legacy compatibility auxiliary and wrapper rules.
  // #1531 keeps the subtitle/shot workspaces mounted across navigation; the
  // two host wrappers stay layout-transparent, so only the host owners change.
  G008: { sha: '76702e72979c07ccff88e4cd7d490be9d35a6ff622e7abeb6511d44b3dfd3cf7', length: 5651 },
  G056: { sha: '67af1ec4b205a310d4cec78a5611a39a4775ffa231f573ab9994fc945c8ada13', length: 4855 },
  G098: { sha: '9a6ede26e4f84dbff112812ad7ffa7dda16cd4e03d3c677efd3b6fc070ce96a2', length: 256 },
  G122: { sha: '850d61a12fd8ba9fbb7b7b9b05c74594692712ab5cf7574f57e5c1e44056720a', length: 1148 },
  // Issues #1466 and #1468 add viewport and object controls to the canvas.
  G044: { sha: '511fb4e28f082e716497d025542a4548e3a02d1a3a77a686e0952bcb045273a7', length: 6614 },
  G081: { sha: '041e7fb40e3cf6124771021fdda73e413cfc971120fbb4bd15ee054f5fa04cbc', length: 27975 },
  G100: { sha: '37e7a5a3661e20720625cf264f84507be52d9ef9e6c1029733474638ea9c8d97', length: 38671 },
  G074: { sha: '59a6e43d579c357f459854c4d5d69474cb969d94f8449e55e28fe8af2f8ec9a0', length: 8936 },
  // Issue #1427 retains these approved design token revisions.
  G001: { sha: '890146dc15d36c3913ac573462afc2f9acbf88b5833923cfe879041bf3597011', length: 461 },
  G002: { sha: '005126f042474c2dfeb1d96ed1ff4825180d353440f28da9fa35830a9c945444', length: 234 },
  G018: { sha: '86fc1684daba75f4aec2bc4f187ceff8238f97c6289fa5e2df76b91bd1f5eedc', length: 9202 },
  G020: { sha: '28a4aa84860f99f2e57f11fab4c3339b134a2445dc05b554b1d33f799ffefad2', length: 4797 },
  // Issues #1496 and #1509 converge the launcher and recovery prompt on DESIGN v2.0.
  G028: { sha: 'db401a255d32ed5964a2e6e4eef1771167ded961ac0bd80cf65e32082bfbce5a', length: 23451 },
  G040: { sha: '73eafd3909d7b917a557a921339a554ba5b6392d9c554cd3cc01e2b8991eb306', length: 3735 },
  G034: { sha: 'f70ad4555457527ab88fe72eaae7615eabf88575872628fea1293adf6d751cf9', length: 5752 },
  G045: { sha: 'd3bcd1c23be2d11975a07ed469630b16e43791c6cdebcf3fb2da45ba44f77337', length: 1572 },
  G047: { sha: '188382a3a369d749f723dfa41d7dd11a4963f5a5f3f3bcf7aa45520db8244ff8', length: 1099 },
  G050: { sha: '4917c2068a03106c11242ce17f3d6bbe75d3ef115032359a49c72c94b1d25140', length: 1311 },
  G051: { sha: 'a97de58bd3abe0b791525025522b30e40b6e001a8a21e555c8888da925879373', length: 4330 },
  G052: { sha: 'a11fdc6cb283726073f3efe286eb1d70d9324fc4125d39c416b7ae854ea35c46', length: 1479 },
  G054: { sha: '8ab48abc684a85b7696b22bfbec5031419a1dfda39f4f0a54ce3d6d7ef55b66a', length: 4261 },
  G088: { sha: '287b045f8d995629ed92455eda9b76e429c3e202ba44a99fd629357b29241a70', length: 13116 },
  G090: { sha: '24d06d9e2542416cb080b785accb54d504621ee1b912fddbacd3768dd64ae305', length: 37914 },
  G093: { sha: '15efbf6b7820edf81bca6c6709926d9f5946c7e2c4492b7029a1ebac937a39c6', length: 1744 },
  G139: { sha: '00657e6901fc39176c2945e16dec6fb5abe7c56cfb90253efd6bee6ca7321540', length: 9508 },
  G140: { sha: '5306134a4e386b86904bd7b7dfb9045ec0016c3403b23e3d82a6562cef00b7b3', length: 14918 },
  G145: { sha: '8685660dac718e0c4e773e69349c0976a4d2ea6299a35dcd52919b725c294b9e', length: 13491 },
};

export function assertDesignV2StylesheetRevision(id: string, target: string): boolean {
  const expected = designV2Revisions[id];
  if (!expected) return false;

  expect(createHash('sha256').update(target, 'utf8').digest('hex'), id).toBe(expected.sha);
  expect(Buffer.byteLength(target, 'utf8'), id).toBe(expected.length);
  return true;
}
