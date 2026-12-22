// SPDX-License-Identifier: CC0-1.0
// ERC-8183 reference implementation, copied unmodified from
// https://eips.ethereum.org/EIPS/eip-8183 (CC0). Do not edit or format.
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/utils/introspection/IERC165.sol";

interface IACPHook is IERC165 {
    function beforeAction(uint256 jobId, bytes4 selector, bytes calldata data) external;
    function afterAction(uint256 jobId, bytes4 selector, bytes calldata data) external;
}
